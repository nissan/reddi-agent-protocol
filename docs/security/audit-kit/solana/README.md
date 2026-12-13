# V1 assurance baseline

Source [nissan/solana-deeds-playbook at 5a5f75afa2b7deb407d772ec1851380cf49950a4](https://github.com/nissan/solana-deeds-playbook/tree/5a5f75afa2b7deb407d772ec1851380cf49950a4/playbook/security). The four files under standard/ are a standalone copy. Use the source README to compare them with the pinned revision. Review upstream changes before updating this pin.

The baseline maps the Pinocchio default build at 3bbffe20f64aa77f8677b7cba72043617d3bae48 only. S1 owns program review, with S7 for economic flows. The reason field identifies the review area. Four scope decisions await confirmation about reward shares, share pricing, swaps and price feeds. All 18 results start unknown. Mapping is not evidence. No verdict extends to optional features, legacy programs, other deployments or other builds.

From this directory run

```sh
(cd standard && python3 -m unittest -v)
python3 standard/check.py baseline.json pinocchio-escrow-v1-default 3bbffe20f64aa77f8677b7cba72043617d3bae48
```

Expect a nonzero exit and 18 unverified IDs. For a candidate, copy baseline.json outside the source tree, set revision to the candidate's full Git SHA, reconfirm scope and supply proof per standard/README.md. Run the checker against that copy with the independently obtained candidate SHA. Attach stdout, exit status, build flags and evidence links to the release review. Stop on errors, failures or unknowns. Human reviewers must validate references, exclusions and deployment identity. This is a manual report, not a required CI check.
