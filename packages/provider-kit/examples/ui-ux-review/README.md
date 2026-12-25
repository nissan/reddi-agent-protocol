# Reddi UI and UX Review

A text specialist for the [RAP provider kit](../../README.md). Give it a task, redacted copy or HTML and optional interaction observations per screen. It returns up to eight prioritized findings with quoted evidence, impact, fixes and acceptance tests. It cannot visit URLs, inspect screenshots or certify WCAG conformance.

## Run without payments

Use Node 20+ and an installed instruction model served by Ollama on loopback. Set MODEL to its exact name. From this directory run

    node review.mjs test
    node review.mjs local job.json "$MODEL"

The test prints a hand-written example. For the sample form the proposed change is to rename Submit to Create project and verify the accessible name and keyboard action. The local command calls the model and checks its result. No model is bundled.

Use unique screen IDs. Add style=true in the job JSON for optional minimal styling or redesign=true for three structural proposals. Choose one before implementation. Proposals are text sketches. Render and test the chosen design separately. Include sibling pages, loading and error states, keyboard traces and measured widths when available. Remove personal data, keys and confidential material before submission.

## Stage on devnet

Use a fresh private directory outside the checkout. Use the kit quickstart for token setup after init and before doctor. With REVIEW pointing to this example directory, run

    rap-provider init --new-wallet
    node "$REVIEW/review.mjs" configure provider.json "$MODEL"
    mkdir staged
    cp review.provider.json staged/provider.json
    cd staged
    rap-provider doctor
    rap-provider start

Run init only once for a new setup. Keep keypairPath absolute. The generator preserves the initialized wallet, price and network, refuses mainnet, and selects a local OpenAI-compatible upstream. Check price, model context and output allowance before offering service. Keep generated config private.

Generate the user message with node review.mjs request job.json. Send it via the kit's metered chat flow at /v1/chat/completions. Check the returned body using node review.mjs check job.json response.json. This buyer-side check happens after generation and cannot prevent billing. It checks structure, priority, quoted substrings, style opt-in and option count. It cannot prove interpretation, uniqueness of ideas or factual correctness. Treat all output as untrusted text.

Before listing, test the unpaid quote, paid devnet completion and signed receipt. Check adversarial input and independently review reports on real flows. Confirm public HTTPS routing, publicUrl, pricing and discovery metadata before rap-provider register. No deployment or registration is performed by this example.

## Evidence and exceptions

| Rules | Rationale and limits |
|---|---|
| A1, T1 | [WCAG labels and instructions](https://www.w3.org/WAI/WCAG22/Understanding/labels-or-instructions.html) and [GOV.UK inputs](https://design-system.service.gov.uk/components/text-input/) support keeping required hints visible. Repeat a consequential amount at confirmation. |
| A2, A3 | [Color](https://www.w3.org/WAI/WCAG22/Understanding/use-of-color.html), [keyboard](https://www.w3.org/WAI/WCAG22/Understanding/keyboard.html) and [hover content](https://www.w3.org/WAI/WCAG22/Understanding/content-on-hover-or-focus.html) constrain badges, tooltips and full-row actions. Test actual interactions. |
| A4, L1, L2 | [Reflow](https://www.w3.org/WAI/WCAG22/Understanding/reflow.html) and [layout stability](https://web.dev/articles/optimize-cls) justify narrow checks and reserved space. Laptop dimensions are a test sample. Selection weight can change if layout stays stable. |
| T2, B1, B2, M1, C1 | [GOV.UK buttons](https://design-system.service.gov.uk/components/button/) and [usability heuristics](https://www.nngroup.com/articles/ten-usability-heuristics/) support clear actions, consistency and visible status. Pagination, primary action count and URL persistence depend on the task. |
| S1–S4, C2 | Typography, accents, brand imagery and mark shapes are house choices. Preserve accessible names and data meaning. Check single observations and discontinuities. |
| P1, P2 | Three options, reference research and cleanup are team workflow preferences. No universal threshold is claimed. |

Inspect all criteria with node review.mjs prompt. Validate with a form that needs a date hint, a multi-action row, a sparse chart and an empty search result. Reject recommendations that hide the hint, merge actions, invent a trend or offer irrelevant creation.
