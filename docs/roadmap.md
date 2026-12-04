# Arrear 2.0 — Project Development Timeline & Implementation Plan

| | |
|---|---|
| **Project** | Arrear 2.0 |
| **Document type** | Engineering Roadmap |
| **Estimated duration** | 11 work weeks (12 calendar weeks including the holidays) |
| **Schedule** | Monday, December 7, 2026 – Sunday, February 28, 2027 |
| **Estimated commitment** | 15–20 focused hours per week (reduced over the holidays) |
| **Estimated development effort** | 165–220 hours |
| **Development approach** | Incremental, test-driven where practical, synthetic-data-first |
| **Primary goal** | Build a polished, demonstrable MVP that can support customer discovery and future pilot development |

---

## Table of Contents

1. [Project Overview](#1-project-overview)
2. [High-Level Timeline](#2-high-level-timeline)
   - [Phase 1: Codebase Audit and Project Foundation](#phase-1-codebase-audit-and-project-foundation)
   - [Phase 2: Data Model and Synthetic Data](#phase-2-data-model-and-synthetic-data)
   - [Phase 3: Data Ingestion Pipeline](#phase-3-data-ingestion-pipeline)
   - [Phase 4: Analytics Studio](#phase-4-analytics-studio)
   - [Phase 5: Patient Intelligence](#phase-5-patient-intelligence)
   - [Phase 6: Revenue Intelligence](#phase-6-revenue-intelligence)
   - [Phase 7: AI Analyst](#phase-7-ai-analyst)
   - [Phase 8: Security, Testing, and Quality](#phase-8-security-testing-and-quality)
   - [Phase 9: Product Polish and Validation](#phase-9-product-polish-and-validation)
3. [Weekly Time Allocation](#3-weekly-time-allocation)
4. [Recommended Development Practices](#4-recommended-development-practices)
5. [Milestone Checkpoints](#5-milestone-checkpoints)
6. [After the MVP](#6-after-the-mvp)
7. [Scope Protection: Features to Defer](#7-scope-protection-features-to-defer)
8. [Risks and Mitigation](#8-risks-and-mitigation)
9. [Definition of MVP Success](#9-definition-of-mvp-success)
10. [Final Development Recommendation](#10-final-development-recommendation)

---

## 1. Project Overview

Arrear 2.0 should be developed in stages.

The objective is not to build every feature at once. It is to establish a reliable data foundation, build the analytical workflows on top of it, and then introduce AI as an additional interface.

### Development sequence

1. Audit and prepare the existing Arrear codebase.
2. Establish a normalized healthcare data model.
3. Build data ingestion and validation.
4. Build Analytics Studio.
5. Build Patient Intelligence.
6. Expand Revenue Intelligence.
7. Integrate AI Analyst.
8. Improve security, testing, and user experience.
9. Prepare the product for demonstrations and customer discovery.

### Development philosophy

Every phase should produce something functional.

Avoid spending weeks building infrastructure that cannot yet demonstrate value. Each major milestone should have a working feature, testable acceptance criteria, and a visible result in the application.

---

## 2. High-Level Timeline

| Week | Dates | Phase | Main deliverable |
|---|---|---|---|
| 1 | Dec 7–13 | 1. Codebase audit and planning | Technical foundation |
| 2 | Dec 14–20 | 2. Data model and synthetic data | Normalized healthcare schema |
| 3 | Dec 21 – Jan 3 | 3. Data ingestion *(holiday weeks, reduced hours)* | FHIR import pipeline |
| 4 | Jan 4–10 | 3. Data ingestion → 4. Analytics Studio | CSV import; dashboard foundation |
| 5 | Jan 11–17 | 4. Analytics Studio | Data exploration dashboard |
| 6 | Jan 18–24 | 5. Patient Intelligence | Care-gap rules and worklist |
| 7 | Jan 25–31 | 5. Patient Intelligence → 6. Revenue Intelligence | Population reporting; synthetic revenue data |
| 8 | Feb 1–7 | 6. Revenue Intelligence | Revenue detection and review workflow |
| 9 | Feb 8–14 | 7. AI Analyst | Safe natural-language analytics |
| 10 | Feb 15–21 | 8. Security and quality | Hardened demo-ready application |
| 11 | Feb 22–28 | 9. Product polish and validation | MVP demonstration and discovery package |

### Parallel track: customer discovery

Discovery runs alongside the build instead of waiting until the end.

| When | Goal |
|---|---|
| Weeks 1–4 | 2–3 conversations, starting with the existing clinic relationship. Main question: are care gaps or revenue the bigger pain? |
| Weeks 5–8 | 1 conversation per week. Show work-in-progress screens and confirm the rules make sense to the people who would use them. |
| Weeks 9–11 | Demo the end-to-end workflow and ask about willingness to pay. |

> If the early conversations show that one module clearly matters more, shift time toward it in Weeks 6–8 instead of building both modules equally.

### Cut line

If the schedule slips, cut in this order without moving the end date:

1. CSV ingestion (ship FHIR only)
2. Free-form AI Analyst questions (support the five fixed test questions only)
3. Second-review support in Revenue Intelligence
4. Data export

Never cut tests, evidence trails, audit logging, or the SQL safety controls.

> **Important:** This is a planning estimate. If the repository requires significant refactoring, the timeline should be adjusted rather than sacrificing testing or security.

---

### Phase 1: Codebase Audit and Project Foundation

**Week 1 · Dec 7–13**

**Objective:** Understand the existing application and establish the technical direction for Arrear 2.0.

The existing foundation already includes React, Express, PostgreSQL, authentication, revenue-oriented rules, flagged items, review workflows, and an Ollama integration. The goal is to preserve working components while identifying architectural gaps.

#### 1a. Repository audit

**Tasks:**

- [ ] Review the frontend structure.
- [ ] Review backend routes, controllers, and services.
- [ ] Inspect the current PostgreSQL schema.
- [ ] Review authentication and session handling.
- [ ] Inspect the rules engine.
- [ ] Inspect the existing Ollama service.
- [ ] Review deployment configuration.
- [ ] Identify duplicated or tightly coupled code.
- [ ] Create a technical debt list.

**Deliverables:**

- Repository architecture diagram
- Existing feature inventory
- List of reusable components
- List of required refactors
- Updated project README

#### 1b. Architecture planning

**Tasks:**

- [ ] Finalize the first Arrear 2.0 MVP scope.
- [ ] Define the normalized healthcare data model.
- [ ] Decide how Python services communicate with Express.
- [ ] Define organization and dataset relationships.
- [ ] Establish a testing strategy.
- [ ] Create development milestones and GitHub issues.

**Deliverables:**

- Initial entity relationship diagram
- API architecture diagram
- Database migration plan
- Prioritized GitHub issue backlog

#### Phase completion criteria

- [ ] You understand the current application architecture.
- [ ] You know which existing tables and services can be reused.
- [ ] You have an approved MVP scope.
- [ ] You can explain how data moves through the application.

---

### Phase 2: Data Model and Synthetic Data

**Week 2 · Dec 14–20**

**Objective:** Establish the healthcare data foundation.

This is one of the most important phases. A weak data model will make every later module more difficult.

#### 2a. Database expansion

Design and implement the first normalized healthcare entities.

**Recommended initial tables:**

- `organizations`
- `organization_memberships`
- `data_sources`
- `datasets`
- `import_jobs`
- `patients`
- `encounters`
- `conditions`
- `observations`
- `procedures`

**Preserve and adapt the useful existing Arrear entities:**

- `users`
- `programs`
- `rules`
- `rule_versions`
- `flagged_items`
- `rule_reviews`
- `audit_events`
- `internal_notes`
- `review_log`

> Avoid creating a second table that duplicates an existing concept without a clear reason.

**Tasks:**

- [ ] Create database migrations.
- [ ] Add organization relationships.
- [ ] Establish internal and external identifiers.
- [ ] Add appropriate foreign keys.
- [ ] Add useful indexes.
- [ ] Define data provenance fields.

**Deliverable:** A working normalized PostgreSQL schema.

#### 2b. Synthea and FHIR exploration

Use Synthea to generate synthetic patient records.

**Tasks:**

- [ ] Install and configure Synthea.
- [ ] Generate a small synthetic patient population.
- [ ] Export FHIR resources.
- [ ] Inspect the JSON structure.
- [ ] Identify relevant resource types.
- [ ] Map FHIR identifiers and references to the Arrear schema.
- [ ] Create sample import fixtures.

**Initial FHIR resources to prioritize:**

- `Patient`
- `Encounter`
- `Condition`
- `Observation`
- `Procedure`
- `MedicationRequest`

**Deliverables:**

- Reproducible synthetic dataset
- FHIR resource documentation
- Initial field mapping
- Sample normalized patient records

#### Phase completion criteria

- [ ] PostgreSQL contains the expanded data model.
- [ ] Synthetic FHIR data is available.
- [ ] You can explain how FHIR resources map to your internal entities.

---

### Phase 3: Data Ingestion Pipeline

**Week 3 · Dec 21 – Jan 3 (holiday weeks, reduced hours) and first half of Week 4**

**Objective:** Allow Arrear to ingest and validate healthcare datasets.

> **Order:** Build 3b (FHIR) first, then 3a (CSV). Synthea data drives every later phase. If the schedule slips, CSV ingestion is the first thing to cut from the MVP.

#### 3a. CSV ingestion

**Tasks:**

- [ ] Create a dataset upload endpoint.
- [ ] Validate file type and size.
- [ ] Parse CSV files.
- [ ] Create configurable field mappings.
- [ ] Validate required fields.
- [ ] Detect duplicate records.
- [ ] Generate import summaries.
- [ ] Store import history.

**Deliverables:**

- Working CSV upload
- Field mapping support
- Import validation report
- Import history

#### 3b. FHIR ingestion

**Tasks:**

- [ ] Build a Python FHIR parsing service.
- [ ] Parse selected FHIR resources.
- [ ] Resolve patient references.
- [ ] Normalize resources.
- [ ] Validate relationships.
- [ ] Handle invalid or incomplete resources.
- [ ] Send normalized records to the backend or database through a controlled service interface.

**Deliverables:**

- Working Synthea FHIR import
- Normalized patient and encounter records
- Import error reporting
- Repeatable ingestion tests

#### Phase completion criteria

A user can import a synthetic dataset and see:

- [ ] How many records were received.
- [ ] How many were accepted.
- [ ] How many were rejected.
- [ ] Which errors occurred.
- [ ] Which dataset the imported records belong to.

> ⚠️ Do not silently discard invalid records.

---

### Phase 4: Analytics Studio

**Second half of Week 4 and Week 5 · Jan 6–17**

**Objective:** Give users visibility into the data they imported.

#### 4a. Dashboard foundation

**Build:**

- [ ] Analytics Studio landing page
- [ ] Dataset overview
- [ ] Total patient count
- [ ] Total encounter count
- [ ] Resource distribution
- [ ] Import history
- [ ] Data quality summary

Use the existing React application and component patterns wherever possible.

**Deliverable:** A functional Analytics Studio dashboard.

#### 4b. Population analytics

**Build:**

- [ ] Patient demographic summaries
- [ ] Encounters over time
- [ ] Diagnoses by category
- [ ] Observation summaries
- [ ] Procedure counts
- [ ] Dataset filters
- [ ] Basic charts and tables

Add sensible empty states and loading states.

**Deliverable:** A user can explore a synthetic healthcare dataset without manually querying PostgreSQL.

#### Phase completion criteria

- [ ] Dashboard metrics match database queries.
- [ ] Filters work.
- [ ] Empty datasets are handled gracefully.
- [ ] Import results are visible.
- [ ] Charts display accurate data.

---

### Phase 5: Patient Intelligence

**Week 6 and first half of Week 7 · Jan 18–28**

**Objective:** Build the first complete care-gap detection workflow.

#### 5a. Rules engine foundation

**Tasks:**

- [ ] Define the care-gap rule format.
- [ ] Establish rule categories.
- [ ] Implement rule execution against normalized records.
- [ ] Store rule versions.
- [ ] Generate findings.
- [ ] Link findings to supporting evidence.

Start with two simple rules. Examples:

- Identify patients whose synthetic records indicate that a selected screening is overdue.
- Identify patients missing a selected follow-up record within a defined time period.

> These rules must use explicit, documented criteria. Synthetic examples should not be presented as clinically validated guidance.

**Deliverable:** Working deterministic care-gap detection.

#### 5b. Care-gap worklist

**Build:**

- [ ] Patient worklist
- [ ] Care-gap categories
- [ ] Status filters
- [ ] Finding detail page
- [ ] Evidence panel
- [ ] Reviewer assignment
- [ ] Review status updates

**Suggested statuses:** `new` · `under_review` · `confirmed` · `not_applicable` · `resolved` · `dismissed`

**Deliverable:** A functional review queue.

#### 5c. Population reporting

**Build:**

- [ ] Total care gaps
- [ ] Care gaps by category
- [ ] Outstanding versus resolved findings
- [ ] Resolution rate
- [ ] Findings over time
- [ ] Basic export functionality

Add tests for each rule and its edge cases.

**Deliverable:** Patient Intelligence MVP.

#### Phase completion criteria

A user can:

- [ ] Import synthetic patient data.
- [ ] Run care-gap rules.
- [ ] View generated findings.
- [ ] Inspect supporting evidence.
- [ ] Review a finding.
- [ ] Update its status.
- [ ] See the result reflected in population analytics.

> 🎯 This is the first major end-to-end product milestone.

---

### Phase 6: Revenue Intelligence

**Second half of Week 7 and Week 8 · Jan 28 – Feb 7**

**Objective:** Expand the original Arrear revenue recovery workflow using the new normalized data foundation.

This phase should preserve the original product identity rather than replacing it with a generic analytics dashboard.

#### 6a. Synthetic revenue data model

**Add or refine:**

- [ ] Claims
- [ ] Claim line items
- [ ] Reporting periods
- [ ] Reporting measures
- [ ] Documentation references
- [ ] Synthetic reimbursement assumptions

Create synthetic revenue records linked to synthetic patients and encounters.

> **Check first (during 2b):** Synthea's FHIR export may already include `Claim` and `ExplanationOfBenefit` resources. If it does, start from those and only generate what's missing.

**Deliverable:** A coherent synthetic revenue dataset.

#### 6b. Revenue opportunity detection

Build at least two deterministic rules. Possible examples:

- Identify a synthetic claim that appears to lack a required supporting element under a configured demonstration rule.
- Identify documentation that may support a reporting opportunity but has not been associated with the relevant synthetic reporting record.

Each rule must define its assumptions and evidence requirements.

**Tasks:**

- [ ] Implement detection rules.
- [ ] Generate opportunity findings.
- [ ] Link findings to relevant claims and encounters.
- [ ] Record rule versions.
- [ ] Add estimated impact calculations where defensible.

**Deliverable:** Revenue Intelligence detection engine.

#### 6c. Review and recovery workflow

Improve the existing Arrear review experience.

**Build:**

- [ ] Revenue opportunity worklist
- [ ] Evidence detail view
- [ ] Reviewer decision workflow
- [ ] Second-review support for selected findings
- [ ] Notes and resolution tracking
- [ ] Estimated opportunity dashboard
- [ ] Audit history

**Deliverable:** Revenue Intelligence MVP.

#### Phase completion criteria

A user can:

- [ ] Import synthetic revenue data.
- [ ] Run revenue detection rules.
- [ ] View potential opportunities.
- [ ] Inspect evidence.
- [ ] Review and resolve opportunities.
- [ ] See estimated financial impact.
- [ ] Trace every decision through audit history.

---

### Phase 7: AI Analyst

**Week 9 · Feb 8–14**

**Objective:** Introduce natural-language analytics without sacrificing database safety or explainability.

#### 7a. AI Analyst backend

**Tasks:**

- [ ] Establish Python service boundaries.
- [ ] Connect the service to Ollama.
- [ ] Define supported analytical questions.
- [ ] Provide schema context.
- [ ] Generate SQL proposals.
- [ ] Introduce SQLGlot or another appropriate SQL parser.
- [ ] Add table and column allowlists.
- [ ] Configure read-only database access.
- [ ] Implement query timeouts and row limits.
- [ ] Log generated queries and execution results.

> ⚠️ Do not rely on keyword filtering as the primary SQL security mechanism.

**Deliverable:** A safe, restricted analytical query pipeline.

#### 7b. AI Analyst interface

**Build:**

- [ ] Natural-language input
- [ ] Query processing state
- [ ] Result tables
- [ ] Basic chart presentation
- [ ] Explanation panel
- [ ] Query or methodology details
- [ ] Error handling
- [ ] Unsupported-question responses

**Test questions:**

1. How many patients have overdue screenings?
2. Which care-gap category has the most outstanding findings?
3. How many encounters occurred each month?
4. Which revenue opportunities remain unresolved?
5. What percentage of findings were resolved?

**Deliverable:** AI Analyst MVP.

#### Phase completion criteria

- [ ] The AI can answer supported questions using actual database results.
- [ ] Invalid or unsafe queries are rejected.
- [ ] Users can understand how an answer was generated.
- [ ] AI responses do not invent missing data.
- [ ] AI cannot modify application or patient records.

---

### Phase 8: Security, Testing, and Quality

**Week 10 · Feb 15–21**

**Objective:** Improve reliability and prepare the application for external demonstrations.

#### 8a. Security review

**Tasks:**

- [ ] Review authentication and session management.
- [ ] Verify backend authorization.
- [ ] Check organization-level data isolation.
- [ ] Review password handling.
- [ ] Verify secrets are not committed.
- [ ] Review CORS and security headers.
- [ ] Check file upload restrictions.
- [ ] Review database permissions.
- [ ] Review SQL execution controls.
- [ ] Review error messages for accidental information exposure.
- [ ] Test audit event creation.

Consider adding stronger authentication controls, including multi-factor authentication, before any production deployment.

**Deliverable:** Security review and remediation checklist.

#### 8b. Testing and reliability

**Add or improve:**

- [ ] Backend unit tests
- [ ] API integration tests
- [ ] Database tests
- [ ] Rules engine tests
- [ ] FHIR parser tests
- [ ] Frontend component tests
- [ ] End-to-end workflow tests

**Test failure scenarios:**

- [ ] Invalid CSV
- [ ] Malformed FHIR JSON
- [ ] Duplicate imports
- [ ] Missing patient references
- [ ] Failed AI requests
- [ ] Invalid SQL
- [ ] Unauthorized access
- [ ] Empty datasets
- [ ] Database connection failures

**Deliverable:** Test suite and bug-fix release.

#### Phase completion criteria

- [ ] Critical workflows have automated tests.
- [ ] Organization data boundaries are tested.
- [ ] Import failures are handled safely.
- [ ] AI query restrictions are verified.
- [ ] No critical known security issues remain unaddressed in the demo environment.

---

### Phase 9: Product Polish and Validation

**Week 11 · Feb 22–28**

**Objective:** Turn the working application into a polished, understandable product that can be demonstrated to potential users.

#### 9a. UX and documentation

**Tasks:**

- [ ] Review navigation.
- [ ] Improve page consistency.
- [ ] Add helpful empty states.
- [ ] Improve loading and error states.
- [ ] Refine charts and tables.
- [ ] Add sample synthetic data.
- [ ] Create a demo account.
- [ ] Update README.
- [ ] Write setup instructions.
- [ ] Document architecture.
- [ ] Document synthetic data limitations.
- [ ] Create a short product walkthrough.

**Deliverable:** Polished demo environment and technical documentation.

#### 9b. End-to-end demonstration and customer discovery

Create a demonstration that follows one complete workflow.

**Suggested demo:**

1. Sign in to Arrear.
2. Open Analytics Studio.
3. Import a synthetic Synthea dataset.
4. Review data quality results.
5. Open Patient Intelligence.
6. Run care-gap detection.
7. Review a finding and inspect its evidence.
8. Open Revenue Intelligence.
9. Review a synthetic revenue opportunity.
10. Ask AI Analyst a question about the dataset.
11. Review the result and its methodology.

Use the finished demo in customer discovery. By this point you should already have held several interviews (see the discovery track in Section 2). Aim for 5–10 people in total, across roles such as:

- Practice managers
- Billing specialists
- Healthcare analysts
- Quality improvement specialists
- Primary care clinicians

Ask about their existing workflows, frustrations, reporting needs, and willingness to pay for a solution.

**Deliverables:**

- Working product demonstration
- Product walkthrough
- Updated README
- Architecture documentation
- Customer interview notes
- Prioritized post-MVP roadmap

#### Phase completion criteria

- [ ] The entire demo workflow works reliably.
- [ ] The product has a clear value proposition.
- [ ] Documentation is sufficient for another developer to run the application.
- [ ] At least 5 customer discovery conversations have been held.
- [ ] The next development phase is based on actual feedback.

---

## 3. Weekly Time Allocation

At 15–20 hours per week, the schedule should protect focused engineering time without assuming that every week will be equally productive. Work around in-person and remote class days, and keep one day a week fully off.

| Activity | Weekly hours |
|---|---|
| Core implementation | 8–10 |
| Testing and debugging | 3–4 |
| Learning and domain research (FHIR, quality-measure specs) | 2 |
| Customer discovery | 1–2 |
| Documentation and planning | 1–2 |

**Holiday weeks (Dec 21 – Jan 3):** plan for roughly half capacity across the two weeks. That counts as one work week, which is why Week 3 spans two calendar weeks.

> During difficult weeks, prioritize one small, completed deliverable over several unfinished features. Set an upper limit on weekly hours too, so the project doesn't crowd out the job search.

---

## 4. Recommended Development Practices

### GitHub workflow

Use GitHub issues to track features and bugs.

**Suggested labels:** `feature` · `bug` · `backend` · `frontend` · `database` · `data-ingestion` · `ai` · `security` · `documentation`

Use feature branches rather than making every change directly on `main`:

```
main
  |
  +-- feature/organization-schema
  |
  +-- feature/fhir-ingestion
  |
  +-- feature/analytics-dashboard
  |
  +-- feature/care-gap-engine
  |
  +-- feature/ai-analyst
```

Each completed feature should include:

- Implementation
- Tests
- Documentation where appropriate
- A clear pull request description

### Testing strategy

Test the logic before polishing the interface. Prioritize:

1. Database integrity
2. Data normalization
3. Rule execution
4. Evidence generation
5. Review workflows
6. SQL safety
7. API permissions
8. Frontend behavior

### Documentation strategy

Maintain these documents in the repository:

```
docs/
  product-specification.md
  architecture.md
  database-schema.md
  data-ingestion.md
  fhir-mapping.md
  rules-engine.md
  ai-analyst.md
  security-model.md
  roadmap.md
```

This will make the project easier to maintain and will also provide strong technical documentation for future collaborators.

---

## 5. Milestone Checkpoints

| Milestone | Target | Definition of done |
|---|---|---|
| M1: Foundation | Sun, Dec 13 | Architecture and backlog established |
| M2: Data foundation | Sun, Dec 20 | Normalized schema and synthetic FHIR data |
| M3: Ingestion | Wed, Jan 6 | FHIR import working (CSV by Jan 10) |
| M4: Analytics Studio | Sun, Jan 17 | Data exploration dashboard |
| M5: Patient Intelligence | Thu, Jan 28 | Complete care-gap workflow |
| M6: Revenue Intelligence | Sun, Feb 7 | Complete revenue review workflow |
| M7: AI Analyst | Sun, Feb 14 | Safe natural-language analytics |
| M8: Quality | Sun, Feb 21 | Security and testing improvements |
| M9: MVP | Sun, Feb 28 | Polished demo and discovery package |

> **Checkpoint rule:** At each milestone, compare where you are against this table. If you're more than a week behind, apply the next item on the cut line in Section 2 rather than pushing the end date.

---

## 6. After the MVP

The MVP is not the same thing as a production-ready healthcare product. The next phase should depend on what customer discovery reveals.

### March 2027 (about 4 weeks): Validation and prioritization

Focus on:

- Conducting additional interviews.
- Finding a design partner.
- Understanding the customer's actual EHR and data environment.
- Identifying the highest-value workflow.
- Validating pricing assumptions.
- Determining whether care-gap intelligence or revenue intelligence is the stronger initial product.

### April – May 2027: Pilot preparation, if justified

Potential work:

- Select one narrowly defined customer workflow.
- Define the required data fields.
- Conduct a formal privacy and security review.
- Establish appropriate agreements.
- Implement the necessary integration or secure data-transfer method.
- Validate findings with qualified customer reviewers.
- Measure operational value.

> ⚠️ Do not move to real PHI merely because the application is technically functional.
>
> Before any real-world PHI pilot, review the applicable HIPAA obligations, business associate relationships, hosting arrangements, security controls, and organizational requirements with qualified professionals.

---

## 7. Scope Protection: Features to Defer

To keep the project achievable, do not add these during the initial MVP build unless customer evidence makes them essential:

- Live Epic integration
- Direct access to production EHR databases
- Automated claims submission
- AI-generated autonomous coding changes
- Predictive patient-risk models
- Automated patient communications
- Complex custom report builders
- Mobile application
- Enterprise billing integrations
- Production multi-tenant PHI hosting

These are potential future directions, not prerequisites for proving the core product concept.

---

## 8. Risks and Mitigation

| Risk | Potential impact | Mitigation |
|---|---|---|
| Expanding scope | Delayed MVP | Protect the must-have feature list |
| Inconsistent healthcare data | Incorrect findings | Build validation and provenance first |
| FHIR complexity | Delayed ingestion | Start with a small resource subset |
| AI hallucinations | Misleading analysis | Ground explanations in query results |
| Unsafe SQL generation | Data exposure or damage | Parser, allowlists, read-only role, limits |
| Compliance complexity | Blocked pilot | Use synthetic data until reviewed |
| Holidays and unplanned interruptions | Slower progress | Built-in holiday slack; focus on one weekly deliverable; use the cut line in Section 2 |
| Unvalidated customer need | Building the wrong product | Conduct interviews early and throughout |

---

## 9. Definition of MVP Success

By the end of February 2027, Arrear 2.0 should be able to demonstrate the following.

### Data foundation

- [ ] Import synthetic healthcare data.
- [ ] Validate and normalize records.
- [ ] Track datasets and import history.

### Patient Intelligence

- [ ] Identify selected care gaps.
- [ ] Display evidence.
- [ ] Support human review.
- [ ] Show population-level metrics.

### Revenue Intelligence

- [ ] Identify selected synthetic revenue opportunities.
- [ ] Display evidence.
- [ ] Support review and resolution.
- [ ] Track estimated financial impact.

### AI Analyst

- [ ] Accept natural-language analytical questions.
- [ ] Generate and validate restricted SQL.
- [ ] Return real database results.
- [ ] Explain the methodology.

### Platform foundation

- [ ] Authenticate users.
- [ ] Enforce permissions.
- [ ] Record audit events.
- [ ] Provide documentation.
- [ ] Run a reliable end-to-end demonstration.

---

## 10. Final Development Recommendation

Do not approach Arrear 2.0 as four separate applications that happen to share a logo. Build one strong data foundation and make the modules different ways of using that foundation.

**The most important engineering sequence:**

> Data ingestion → Normalization → Deterministic rules → Evidence → Human review → Analytics → AI assistance

The AI Analyst should come after the data and rules are trustworthy. A beautiful AI interface cannot compensate for unreliable underlying healthcare data.

**The most important business sequence:**

> Working synthetic demo → Customer discovery → Design partner → Validated workflow → Secure pilot → Paid product

An 11-week MVP is a reasonable first target at 15–20 hours per week, provided you keep the scope disciplined. Extra time should go into testing, domain research and customer discovery, not into more features. A production healthcare SaaS product will require additional engineering, security, compliance, and customer-validation work.

> The goal is not simply to finish Arrear. It is to build something a healthcare organization can look at and say: **"This solves a problem we actually have."**