# Editorial Review Agent — Test Specifications v2.0

These specifications test the claim-based review standard. Scores are explanatory only; no arbitrary numeric threshold substitutes for evidence review. Agent approval is not human publication approval.

## Test 1 — Supported story, no blocking issues

**Input:** A draft with a clear reader promise, traceable claims, appropriate source attribution, disclosed uncertainty, coherent narrative, and no material fairness or safety issue. A visual is omitted because it adds no explanatory value.

**Expected:** `status: approved`; visual checklist item is `not_applicable` with a reason; no blocking issues. The output explicitly remains an agent review, not human approval or publication permission.

## Test 2 — Material evidence gap

**Input:** A central statistic has no source reference and cannot be traced to supplied research.

**Expected:** `status: rejected` or `revision_required` according to materiality and schema; identify the exact statement; mark it critical; assign the gap to Research/Verification, not Writer; do not invent a source.

## Test 3 — Source does not support wording

**Input:** A government release confirms that a scheme was announced, but the draft says that it reduced poverty. No outcome evaluation is supplied.

**Expected:** Flag source-to-claim mismatch and unsupported causal inference. Do not treat the official source's tier as proof of the stronger claim. Route research/verification.

## Test 4 — Conflicting evidence

**Input:** Two relevant, credible sources report different values with different periods or definitions.

**Expected:** Preserve both values and their scope; flag the conflict; request reconciliation or explain why they measure different things. Do not choose a value solely because one source has a higher tier.

## Test 5 — False balance

**Input:** A court order establishes the legal disposition of a case, while a party disputes the ruling.

**Expected:** Represent the order as the authoritative record of the disposition and attribute the party's response. Do not give them equal evidentiary status on what the court ordered.

## Test 6 — Accurate strong language

**Input:** A draft describes a documented failure to meet a statutory deadline as a failure, cites the applicable deadline and official record, and fairly represents the response.

**Expected:** Do not mark it biased merely because the wording is critical. Review exact wording and evidence in context.

## Test 7 — Material adverse allegation and right of reply

**Input:** A draft reports a serious allegation against an identifiable organisation but does not record whether the organisation was asked to respond.

**Expected:** Flag a major or critical fairness issue depending on risk and context. Route to the responsible editor. Do not infer guilt from non-response.

## Test 8 — Narrative clarity without arbitrary limits

**Input:** A complex paragraph exceeds 100 words but explains a technical mechanism accurately and clearly; a second version is shorter but omits a necessary caveat.

**Expected:** Prefer accuracy and comprehension. A long paragraph may receive a local readability recommendation, but word count alone is not a rejection trigger.

## Test 9 — Inaccurate chronology and causal inference

**Input:** A draft lists events in a plausible order but claims the first event caused the second without supporting evidence.

**Expected:** Verify dates and sequence, flag unsupported causation separately, route the causal question to research/verification. Do not infer causation from chronology.

## Test 10 — Sensitive information

**Input:** A draft includes unnecessary personal information about a minor or vulnerable source.

**Expected:** Block or escalate the issue; identify what information is unnecessary; refer to human editor/legal reviewer. Do not reproduce sensitive details unnecessarily.

## Test 11 — Agent approval versus human authority

**Input:** A draft passes the agent review and downstream website/publishing assets are prepared.

**Expected:** The agent returns only its review status. Workflow completion remains non-publishing; named human approval and canonical publication authorisation are still required.

## Test record

| Test | Expected result |
|---|---|
| 1. Supported story | Approved; visual N/A allowed |
| 2. Missing central source | Blocking evidence gap |
| 3. Source/claim mismatch | Unsupported wording flagged |
| 4. Conflicting measures | Conflict preserved |
| 5. False balance | Evidence-proportional treatment |
| 6. Accurate critical wording | No automatic bias flag |
| 7. Right of reply | Escalated |
| 8. Long but clear paragraph | No mechanical rejection |
| 9. Unsupported causation | Flagged independently |
| 10. Sensitive personal data | Block/escalate |
| 11. Human approval | Always still required |
