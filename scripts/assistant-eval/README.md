# Assistant test questions (OCT-375)

Real questions for the dashboard assistant with known answers, to tell whether a change to its prompt or
tools helped. The known answers are read from Core when the run starts, so they hold for any
organization with some activity.

It needs a running Core with the assistant set up (OpenAI key and model, and an MCP server OpenAI can
reach) and calls the paid model once per question.

| Setting | What |
|---|---|
| `OCTAP_API_URL` | Core, such as `http://localhost:3000` |
| `OCTAP_ID_TOKEN` | A Google ID token of an Owner or Developer. It lasts an hour; don't save it in a file |
| `OCTAP_ORGANIZATION_ID` | An organization with test data only: answers are written to disk |
| `EVAL_LABEL` | Names the result file, such as `before` and `after` |
| `EVAL_ONLY` | Some questions only, by id, separated by commas |

```sh
node scripts/assistant-eval/run.mjs
```

Each question ends as `OK` (the answer has the known values), `WRONG`, `CHECK` (a person decides, see
`manual`) or `FAILED`. Results go to `results/`, which git ignores. Token use is in Core's log, in each
`assistant.turn` line.

For a baseline, run it on the commit before the change. Questions about the summary tools have a known
answer only from a Core that has those routes.
