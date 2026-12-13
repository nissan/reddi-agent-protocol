#!/usr/bin/env python3
"""A small /v1/systemone server for an encoder decision model (GLiNER2.5-Decide).

Ollama and LM Studio serve POST /v1/systemone for the decision models they
run. An encoder classifier such as fastino/GLiNER2.5-Decide is not one of
them, so this file serves the same route for it, on this machine only. The
provider kit then fronts it like any other System One model:

    "upstream": { "provider": "systemone", "baseUrl": "http://127.0.0.1:8881/v1", "model": "gliner2.5-decide" }

Install and run (Python 3.10 or later; the weights are about 2 GB):

    pip install "gliner2[local]"
    python server.py

Settings, as environment variables:

    SYSTEMONE_MODEL  the Hugging Face repository or a local folder (default fastino/GLiNER2.5-Decide)
    SYSTEMONE_NAME   the model name requests must use (default gliner2.5-decide)
    SYSTEMONE_HOST   the address to listen on (default 127.0.0.1; keep it there, the kit is the public door)
    SYSTEMONE_PORT   the port (default 8881)
    SYSTEMONE_DEVICE cpu, mps or cuda (default: the library's own choice)

What it answers, for each question in a request:

    choice  { "type": "choice", "choice": <label>, "probabilities": { label: p }, "confidence": p }
    noul    { "type": "noul", "noul": p }   (the probability of "true")

A choice's probabilities are a softmax over its labels, so they add up to 1.
A noul is the same model choosing between "true" and "false" as two labels.
They are the model's own numbers; nothing here calibrates them.
"score" questions are not served.
"""
from __future__ import annotations

import json
import os
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Callable, Mapping

MAX_BODY_BYTES = 256 * 1024
MAX_QUESTIONS = 8
TASK = "decision"

# One input and one question in; a probability for each label out.
Scorer = Callable[[str, str, Mapping[str, str]], Mapping[str, float]]


class BadRequest(Exception):
    pass


def gliner_scorer(repo: str, device: str | None) -> Scorer:
    """Loads the model once. Every call is one forward pass over the text and the labels."""
    from gliner2.classification import ClassificationSchema, Classifier

    classifier = Classifier.from_pretrained(repo, **({"device": device} if device else {}))
    classifier.eval()
    lock = threading.Lock()

    def score(text: str, instructions: str, labels: Mapping[str, str]) -> Mapping[str, float]:
        schema = ClassificationSchema().single(TASK, dict(labels), instruction=instructions or None)
        with lock:
            scores = classifier.score(text, schema)
        return {label: float(scores.probability(TASK, label)) for label in labels}

    return score


def text_of(state: Any) -> str:
    if isinstance(state, str):
        return state
    if isinstance(state, (dict, list)):
        return json.dumps(state, ensure_ascii=False)
    raise BadRequest("state must be text or a JSON object")


def labels_of(question: Mapping[str, Any]) -> dict[str, str]:
    kind = question.get("type")
    criteria = question.get("criteria")
    if kind == "choice":
        if isinstance(criteria, list):
            criteria = {label: label for label in criteria}
        if not isinstance(criteria, dict) or not 2 <= len(criteria) <= 26:
            raise BadRequest("a choice question needs criteria: 2 to 26 labels, each with what it means")
    elif kind == "noul":
        criteria = criteria if isinstance(criteria, dict) else {}
        criteria = {"true": criteria.get("true") or "Yes", "false": criteria.get("false") or "No"}
    else:
        raise BadRequest('this server answers "choice" and "noul" questions')
    labels: dict[str, str] = {}
    for label, meaning in criteria.items():
        if not isinstance(label, str) or not label.strip() or not isinstance(meaning, str):
            raise BadRequest("each criterion is a label with a text description")
        labels[label] = meaning.strip() or label
    return labels


def answer(score: Scorer, state: str, question: Any) -> dict[str, Any]:
    if not isinstance(question, dict):
        raise BadRequest("each question is an object with type, instructions and criteria")
    instructions = question.get("instructions")
    if instructions is not None and not isinstance(instructions, str):
        raise BadRequest("instructions must be text")
    labels = labels_of(question)
    probabilities = {label: min(1.0, max(0.0, float(p))) for label, p in score(state, instructions or "", labels).items()}
    if question["type"] == "noul":
        return {"type": "noul", "noul": probabilities["true"]}
    choice = max(labels, key=lambda label: probabilities[label])
    return {"type": "choice", "choice": choice, "probabilities": probabilities, "confidence": probabilities[choice]}


def decide(score: Scorer, name: str, body: Any) -> dict[str, Any]:
    if not isinstance(body, dict):
        raise BadRequest("send a JSON object")
    if body.get("model") != name:
        raise BadRequest(f'model must be "{name}"')
    if "state" not in body:
        raise BadRequest("state is required")
    questions = body.get("questions")
    if not isinstance(questions, dict) or not 1 <= len(questions) <= MAX_QUESTIONS:
        raise BadRequest(f"questions must hold 1 to {MAX_QUESTIONS} named questions")
    state = text_of(body["state"])
    started = time.perf_counter()
    answers = {key: answer(score, state, question) for key, question in questions.items()}
    return {"model": name, "answers": answers, "latency_ms": round((time.perf_counter() - started) * 1000, 1)}


def handler_for(score: Scorer, name: str) -> type[BaseHTTPRequestHandler]:
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, *_: Any) -> None:  # Inputs are the buyer's; nothing about a request is logged.
            return

        def reply(self, status: int, body: dict[str, Any]) -> None:
            data = json.dumps(body).encode()
            self.send_response(status)
            self.send_header("content-type", "application/json")
            self.send_header("content-length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def do_GET(self) -> None:
            if self.path.rstrip("/") == "/v1/models":
                self.reply(200, {"object": "list", "data": [{"id": name, "object": "model"}]})
            else:
                self.reply(404, {"error": "not found"})

        def do_POST(self) -> None:
            if self.path.rstrip("/") != "/v1/systemone":
                self.reply(404, {"error": "not found"})
                return
            try:
                length = int(self.headers.get("content-length") or "0")
            except ValueError:
                length = -1
            if length < 1 or length > MAX_BODY_BYTES:
                self.close_connection = True
                self.reply(413 if length > MAX_BODY_BYTES else 400, {"error": f"send a JSON body of at most {MAX_BODY_BYTES} bytes"})
                return
            try:
                body = json.loads(self.rfile.read(length))
                self.reply(200, decide(score, name, body))
            except (BadRequest, json.JSONDecodeError, UnicodeDecodeError) as problem:
                self.reply(400, {"error": str(problem) if isinstance(problem, BadRequest) else "the body is not JSON"})
            except Exception:  # The model failed: say so without the input or a trace.
                self.reply(500, {"error": "the model could not answer"})

    return Handler


def main() -> None:
    repo = os.environ.get("SYSTEMONE_MODEL", "fastino/GLiNER2.5-Decide")
    name = os.environ.get("SYSTEMONE_NAME", "gliner2.5-decide")
    host = os.environ.get("SYSTEMONE_HOST", "127.0.0.1")
    port = int(os.environ.get("SYSTEMONE_PORT", "8881"))
    print(f"loading {repo} ...", file=sys.stderr, flush=True)
    score = gliner_scorer(repo, os.environ.get("SYSTEMONE_DEVICE") or None)
    server = ThreadingHTTPServer((host, port), handler_for(score, name))
    print(f"{name} is answering at http://{host}:{port}/v1/systemone", file=sys.stderr, flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
