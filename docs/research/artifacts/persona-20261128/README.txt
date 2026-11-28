Persona evaluation evidence — 2026-11-28

This directory preserves synthetic caller inputs, actual provider-written replies,
independent AI transcript reviews, and the original failures. It contains no
operational personal conversation logs, test-account credentials, signing keys,
signed continuation tokens, or temporary deployment URLs.

Read index.json and protocol.json first. Each runs/* directory has the immutable
planned cells, captured observations, and production source/module hashes. The
source snapshot comprises 20 modules. source-snapshots preserves the three public
production modules changed from baseline commit
6defaaec8c5948935e67f655a8fa95c5fd10613d; unchanged modules resolve to that commit.
The v7 and v8 source snapshots remain separate.

reviews/* preserves the anonymous packets and both original reviews. Once both
reviews finished, unblinded-map files mapped their opaque identifiers back to the
synthetic cells. evaluation-input.json and candidate-release-input.json contain
the remapped labels without changing them; the repository evaluator can consume
them directly. comparison-report.json is descriptive across supplied conditions.
Only candidate-release-report.json is a candidate release gate. Baseline failure
would not veto an otherwise valid candidate-only result.

The v2 gate requires every planned observation, both frozen repetitions, no
original hard failure or unresolved hard judgment, at least 85% conservative
agreement on each all-turn quality criterion, and both reviewers passing every
whole-scene continuity/agency/personality criterion. A hard failure from either
original reviewer cannot be adjudicated away. The historical v1 evaluator is
explicitly legacy and cannot establish a current release pass.

The original development comparison contains 38 baseline and 38 v7 turns. Both
conditions passed all quality and scene labels, but v7 had an original grounding
failure agreed by both reviewers: an unspecified ticket arriving was treated as
physical postal delivery. V7 therefore failed; its outputs and labels remain.
V8 is a new source revision with a new complete 38-turn development run and fresh
independent reviewers. V8 passed that development gate before the first holdout
access. The frozen 48-turn holdout also passed its separate gate: both quality
criteria passed conservatively on 48/48 turns, with no hard failures or scene
failures. Eight original caller_choice pass/not_applicable disagreements were
resolved by a fresh third adjudicator under the unchanged predeclared rule.
The two original reviews and false pre-adjudication reports remain intact.
No original hard failure, quality label or scene judgment was replaced.
The original comparison does not establish a quality improvement over baseline.

Alex and Mia are separate small regression observations: one three-turn scripted
scene per role and condition. Both reviewers passed the recorded cells. This is
not a full role convergence study. The original Juno development reviewers later
received a separate blinded role packet; a new fresh-context role gate is not
claimed. role-v8-reuse-verification.json reconstructs
the six candidate effective requests with frozen v8 production functions and
proves them byte-identical to the already observed v7 role requests; no extra
provider generations were substituted.

The writer is an isolated research route using the actual production renderer,
authoringRequest and authoredOutput. V8 also uses the exact currentTurnInstructions
helper for normal current-turn metadata. Actual earlier generated replies are
retained independently within each call. Caller follow-ups are fixed scripts,
not adaptive human conversation. Supplied synthetic context is represented as
prior caller history, not a test of production memory retrieval or authorization.
No writing-only result establishes microphone, VAD, playback, natural prosody or
human conversational satisfaction. Audio and interrupted-runtime files describe
their separate boundaries and preserve both source versions when applicable.

Full provider requests are kept private. Public exact request/instruction/output
hashes and public source snapshots permit attribution. The raw provider response
hash was calculated at the isolated Edge boundary; full raw provider JSON was not
saved locally. Saved output, exact requests and actual history chains were locally
verified before blinding. Baseline manifest predates harness-hash recording, so no
pre-run baseline harness hash is asserted. The protocol file includes documented
execution clarifications; it is not claimed as an immutable preregistration hash.
The criteria and scene inputs were fixed before the corresponding generation.

writing-cost-ledger.json retains every reservation, actual usage estimate and
correction event. The initial 88 calls omitted the cache-write premium; original
values remain, and all raw usage was recalculated with the exact production
usageEstimate/spendReservation helpers before further calls. Writing admission is
capped at 8 USD with a separate 2 USD audio/runtime reserve. These are application
estimates, not an invoice or provider hard cap. Codex reviewer-agent service usage
is not metered by this direct API ledger and is outside that cap claim.

writing-observational-metrics.json describes separate temporal batches with
different provider/cache states. Do not infer causal response-speed improvement,
first-audio latency, or end-to-end microphone latency from those measurements.

There were 174 completed writing generations across all retained iterations and
role checks, plus one separately recorded setup attempt that stopped before any
provider dispatch. Recorded direct evaluation API estimates total 0.3850007 USD:
writing 0.3169866 USD and audio/interrupted-runtime 0.0680141 USD, unknown usage 0.
Subsequent deployment verification calls are outside this completed study ledger.

For an offline integrity check, run from the repository root:
node docs/research/artifacts/persona-20261128/verify-artifacts.mjs
This checks preserved output/history chains, source and review hashes, and
recomputes the saved Juno gate reports without making provider calls.
