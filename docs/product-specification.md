# Arrear 2.0 — Product Specification & Product Requirements Document

| | |
|---|---|
| **Product** | Arrear 2.0 |
| **Category** | Healthcare Intelligence & Revenue Opportunity Platform |
| **Document type** | Product Specification |
| **Version** | 1.0 |
| **Status** | Proposed product direction |
| **Initial development environment** | Synthetic healthcare data |
| **Primary technology direction** | React, Node.js, Express, PostgreSQL, Python, FHIR, Ollama |

---

## Table of Contents

1. [Executive Summary](#1-executive-summary)
2. [Product Vision](#2-product-vision)
3. [Problem Statement](#3-problem-statement)
4. [Target Users](#4-target-users)
5. [Core Product Modules](#5-core-product-modules)
6. [Shared Platform Capabilities](#6-shared-platform-capabilities)
7. [Proposed System Architecture](#7-proposed-system-architecture)
8. [Proposed Data Model](#8-proposed-data-model)
9. [Data Strategy](#9-data-strategy)
10. [Security, Privacy, and Compliance Requirements](#10-security-privacy-and-compliance-requirements)
11. [MVP Definition](#11-mvp-definition)
12. [Success Metrics](#12-success-metrics)
13. [Business Model Hypothesis](#13-business-model-hypothesis)
14. [Product Roadmap](#14-product-roadmap)
15. [Product Principles](#15-product-principles)
16. [Final Product Definition](#final-product-definition)

---

## 1. Executive Summary

Arrear 2.0 is a healthcare intelligence platform designed to help healthcare organizations identify overlooked opportunities in their clinical and operational data.

Healthcare organizations generate large amounts of information through electronic health records, encounters, diagnoses, procedures, claims, and quality reporting systems. However, valuable information can remain disconnected, underutilized, or insufficiently translated into actionable workflows.

Arrear aims to bridge that gap.

The platform will transform healthcare data into actionable intelligence through three interconnected capabilities:

- **Patient Intelligence:** Identify care gaps, overdue preventive services, and populations that may need follow-up.
- **Revenue Intelligence:** Identify potential missed reimbursement, documentation opportunities, and quality-incentive reporting gaps.
- **AI Analyst:** Allow users to explore healthcare data using natural language, generate analytical queries, and understand findings with supporting evidence.

These capabilities will be supported by an **Analytics Studio** for importing, validating, organizing, and exploring healthcare datasets.

> Arrear is **not** intended to replace an EHR, make autonomous clinical decisions, or independently submit billing claims. It is an analytical and operational support layer that helps human teams understand their data and decide what action to take.

---

## 2. Product Vision

**Vision statement:**

> Make healthcare data more actionable by helping organizations uncover the opportunities, gaps, and insights hidden within their existing information.

Arrear should eventually serve as a centralized intelligence layer that can work alongside different healthcare data systems rather than being tied to a single EHR vendor.

### Long-term ambition

Arrear could evolve into a platform that supports:

- Independent primary care practices
- Multi-location healthcare organizations
- Revenue cycle management teams
- Population health analysts
- Quality improvement teams
- Healthcare administrators
- Organizations participating in value-based care programs

The initial customer segment to investigate is **independent primary care practices with approximately 5–30 providers**. This is a market hypothesis that must be validated through customer discovery.

---

## 3. Problem Statement

Healthcare organizations face several related challenges.

### 3.1 Fragmented healthcare data

Relevant information may be distributed across:

- Patient demographics
- Encounters
- Diagnoses
- Procedures
- Observations and laboratory results
- Medication records
- Claims and billing information
- Quality-measure reporting systems

This makes it difficult to obtain a complete operational picture.

### 3.2 Missed care opportunities

Patients may have overdue preventive services, screenings, or follow-up appointments that are difficult to identify at scale.

### 3.3 Revenue and reporting gaps

Clinical documentation may contain information relevant to reimbursement or quality reporting that has not been appropriately reviewed, coded, or submitted.

### 3.4 Limited analytical accessibility

Many practices lack dedicated data analysts or sophisticated analytics infrastructure. Answering seemingly simple questions may require manual reports, spreadsheet work, or assistance from an EHR vendor.

### 3.5 Limited transparency

A finding is not useful if the user cannot understand why it appeared, what evidence supports it, or what should happen next.

> **Arrear's opportunity:** Convert healthcare data into explainable findings and human-reviewed workflows.

---

## 4. Target Users

| User | Primary needs | Arrear capabilities |
|---|---|---|
| Practice administrator | Operational visibility and performance | Dashboards and summaries |
| Billing specialist | Identify possible missed revenue opportunities | Revenue Intelligence |
| Quality improvement specialist | Track care gaps and quality measures | Patient Intelligence |
| Healthcare analyst | Explore data and generate reports | Analytics Studio and AI Analyst |
| Clinical reviewer | Verify patient-level findings | Evidence trails and review queues |
| Organization owner | Manage users, permissions, and oversight | Administration and audit logs |

### Initial ideal customer profile

A possible first customer is an independent primary care practice with:

- Approximately 5–30 providers
- An established EHR
- Limited internal analytics resources
- A need to improve preventive care tracking or revenue reporting
- An administrator or practice manager willing to participate in a pilot

> This profile is a starting hypothesis, not a confirmed market requirement.

---

## 5. Core Product Modules

### Module A: Analytics Studio

**Purpose:** Provide a central workspace for importing, validating, organizing, and exploring healthcare data.

Analytics Studio is the foundation of Arrear 2.0. The other modules depend on having consistent, structured data.

#### A1. Data ingestion

Support multiple data sources over time:

- CSV uploads
- JSON imports
- FHIR JSON resources
- Synthetic Synthea datasets
- Future EHR integrations

**Initial import priority:**

1. Synthea-generated FHIR data
2. CSV files with documented column mappings
3. Manually uploaded JSON data

#### A2. Data mapping

Allow users to map incoming fields to Arrear's normalized data model.

**Example:**

| Incoming field | Normalized field |
|---|---|
| Patient ID | `patient.external_id` |
| Birth Date | `patient.birth_date` |
| Encounter Date | `encounter.started_at` |
| Diagnosis Code | `condition.code` |
| Observation Value | `observation.value` |

The mapping process should identify:

- Missing required fields
- Unsupported formats
- Duplicate records
- Invalid dates
- Unrecognized terminology codes
- Inconsistent patient identifiers

#### A3. Data quality report

Each import should produce a report containing:

- Records received
- Records successfully imported
- Records rejected
- Duplicate records
- Missing values
- Validation errors
- Warnings requiring review

#### A4. Dataset management

Users should eventually be able to:

- View imported datasets
- Review import history
- See data source information
- Track import timestamps
- Reprocess a dataset
- View validation results

#### MVP acceptance criteria

- [ ] A user can upload a valid CSV or supported FHIR dataset.
- [ ] The system validates incoming data.
- [ ] Invalid records are not silently accepted.
- [ ] The user can see a clear import summary.
- [ ] Imported data is stored in normalized PostgreSQL tables.
- [ ] Dataset provenance is retained.

---

### Module B: Patient Intelligence

**Purpose:** Identify patient-level and population-level care opportunities.

This module transforms clinical information into actionable care-gap worklists.

#### Initial use cases

- Identify patients overdue for selected preventive screenings.
- Identify patients with missing or incomplete follow-up information.
- Identify populations with outstanding care opportunities.
- Track care-gap resolution over time.

#### Initial care-gap examples

- Patients overdue for colorectal cancer screening.
- Patients overdue for a selected preventive visit.
- Patients missing a required follow-up observation.
- Patients whose recorded clinical information suggests a measure may need review.

> These examples are analytical demonstrations. Actual clinical eligibility rules must be validated against authoritative guidelines and the applicable reporting program before use in a live practice.

#### B1. Care-gap detection

A deterministic rules engine evaluates normalized patient data against configured criteria.

Each finding should include:

- Patient reference
- Care-gap category
- Rule identifier and version
- Detection date
- Supporting evidence
- Applicable time period
- Review status

#### B2. Patient worklists

Users can filter and organize findings by:

- Care-gap type
- Status
- Detection date
- Assigned reviewer
- Relevant patient cohort

#### B3. Review workflow

Possible statuses:

| Status | Meaning |
|---|---|
| `new` | Newly detected, not yet reviewed |
| `under_review` | A reviewer is evaluating the finding |
| `confirmed` | Reviewer confirmed the finding is valid |
| `not_applicable` | Finding does not apply to this patient |
| `resolved` | The gap has been addressed |
| `dismissed` | Finding was dismissed |

A user should be able to record why a finding was resolved or dismissed.

#### B4. Population analytics

Provide aggregate information such as:

- Total patients in a dataset
- Number of patients with identified care gaps
- Care gaps by category
- Percentage of findings resolved
- Outstanding findings over time

#### MVP acceptance criteria

- [ ] At least two deterministic care-gap rules work against synthetic patient data.
- [ ] Every finding links to its supporting records.
- [ ] Findings can be reviewed and assigned a status.
- [ ] Status changes are recorded.
- [ ] Population-level metrics match the underlying records.

---

### Module C: Revenue Intelligence

**Purpose:** Identify potential missed reimbursement and reporting opportunities.

This module preserves the original Arrear concept. The original Arrear project focuses on identifying clinical documentation that may support reporting or reimbursement opportunities but has not been appropriately submitted or reviewed. Arrear 2.0 expands this into a broader revenue intelligence workflow.

#### Initial use cases

- Identify potentially relevant documentation that has not been matched to a reporting opportunity.
- Flag incomplete or inconsistent documentation for review.
- Identify potential quality-reporting gaps.
- Track reviewer decisions and resolution.
- Estimate potential financial impact using clearly labeled assumptions.

#### C1. Revenue opportunity detection

Use configurable rules to identify records that may warrant review.

Examples:

- A synthetic encounter contains documentation relevant to a reporting measure.
- A synthetic claim is missing an expected supporting code.
- A documentation record appears inconsistent with a configured reporting requirement.
- A potential incentive opportunity has not been reviewed.

#### C2. Opportunity worklist

Each opportunity should include:

- Opportunity category
- Patient reference
- Encounter or claim reference
- Detection rule
- Evidence
- Estimated financial impact, if applicable
- Review status
- Assigned reviewer

#### C3. Financial impact estimates

Show potential financial impact only when a defensible calculation is available.

Every estimate should identify:

- Its calculation method
- The assumptions used
- The applicable reporting period
- Whether the amount is estimated or confirmed

> ⚠️ Do not represent hypothetical recovered revenue as actual revenue.

#### C4. Human review and approval

Preserve the strongest existing Arrear workflow:

1. Detection rule identifies an opportunity.
2. Evidence is assembled.
3. Analyst reviews the finding.
4. Analyst confirms, rejects, or requests additional review.
5. Final decision is logged.
6. Resolution is tracked.

For sensitive or high-impact changes, support a second reviewer.

#### C5. Audit history

Maintain a record of:

- Original finding
- Reviewer
- Decision
- Timestamp
- Supporting evidence
- Rule version
- Any subsequent changes

#### MVP acceptance criteria

- [ ] Synthetic claims and clinical records can be imported.
- [ ] At least two revenue opportunity rules work against test data.
- [ ] Opportunities include evidence and rule-version references.
- [ ] Review decisions are recorded.
- [ ] Financial estimates are labeled as estimates.
- [ ] No claims are automatically submitted or altered.

---

### Module D: AI Analyst

**Purpose:** Make healthcare data easier to explore through natural language.

AI Analyst should allow a user to ask questions about a dataset without needing to write SQL manually.

**Example questions:**

- How many patients have overdue screenings?
- Which care-gap category has the highest number of outstanding findings?
- Show me the number of encounters by month.
- Which revenue opportunities remain unresolved?
- What changed in the number of flagged opportunities this quarter?

#### Technical direction

Use a local Ollama model initially, with a Python service responsible for AI-assisted analytical workflows.

> The AI should **not** have unrestricted database access.

#### Proposed workflow

1. User submits a natural-language question.
2. The backend retrieves the available schema and permitted data context.
3. The AI proposes a SQL query.
4. A SQL validation layer parses and validates the query.
5. The system checks table and column permissions.
6. The query is presented for review or executed under a restricted read-only database role according to the configured approval policy.
7. The result is returned.
8. The AI explains the result using the actual query output and available evidence.

#### Required safeguards

- Read-only database credentials
- Table and column allowlists
- SQL parser validation, not keyword filtering alone
- Query timeouts
- Row limits
- Query logging
- No arbitrary database writes
- No autonomous changes to patient records
- No unsupported medical or reimbursement conclusions

> The current Arrear SQL validation approach is a useful prototype, but it should be upgraded to proper parsing and database-level restrictions before this feature is used with sensitive data.

#### AI explanation format

Each answer should ideally contain:

| Section | Content |
|---|---|
| **Answer** | A concise response |
| **Method** | What data and filters were used |
| **Evidence** | The query or underlying records supporting the result |
| **Limitations** | Missing or incomplete data that could affect the result |

#### MVP acceptance criteria

- [ ] Users can ask at least five supported natural-language questions.
- [ ] AI-generated queries pass through validation.
- [ ] Queries execute using restricted permissions.
- [ ] Results are grounded in actual query output.
- [ ] Unsupported questions receive a clear explanation rather than fabricated results.

---

## 6. Shared Platform Capabilities

These capabilities support every module.

### 6.1 Authentication and authorization

Initial roles:

| Role | Permissions |
|---|---|
| Owner | Organization and user administration |
| Analyst | Dataset exploration and analytical workflows |
| Reviewer | Review and resolve findings |
| Viewer | Read-only access to permitted dashboards |

> The system should enforce permissions on the backend, not just hide frontend controls.

### 6.2 Audit logging

Record important events, including:

- User login and logout
- Dataset imports
- Data validation results
- Rule changes
- Findings created
- Findings reviewed
- Status changes
- AI-generated queries
- Administrative changes

Audit logs should be append-only from the application's normal user workflows.

### 6.3 Organization and tenant structure

Arrear should eventually support multiple healthcare organizations.

Recommended concepts:

- Organization
- User membership
- Dataset
- Data source
- Patient
- Encounter
- Clinical resource
- Claim
- Finding
- Rule
- Review

> Even during the synthetic-data phase, design the database so that records can be associated with an organization. This avoids expensive architectural changes later.

### 6.4 Explainability

Every finding should answer:

- Why was this flagged?
- Which rule identified it?
- What records support it?
- When was it identified?
- Who reviewed it?
- What happened afterward?

> Explainability is a core product requirement, not an optional feature.

---

## 7. Proposed System Architecture

### High-level architecture

```
                  ARREAR 2.0
                       |
        +--------------+--------------+
        |                             |
    React Frontend                API Layer
        |                       Node / Express
        |                             |
        +---------------+-------------+
                        |
                   PostgreSQL
                        |
        +---------------+----------------+
        |               |                |
  Data Ingestion   Rules Engine     Audit / Review
        |               |                |
        +---------------+----------------+
                        |
                 Python Services
                        |
                AI Analyst Service
                        |
                     Ollama
```

### Frontend

**Technology:** React + Vite

Responsibilities:

- Authentication screens
- Dashboard
- Analytics Studio
- Patient Intelligence
- Revenue Intelligence
- AI Analyst
- Review queues
- Administrative settings

### Backend

**Technology:** Node.js + Express

Responsibilities:

- API endpoints
- Authentication
- Authorization
- Organization and dataset management
- Data ingestion orchestration
- Rules execution
- Review workflows
- Audit events
- Communication with Python services

### Database

**Technology:** PostgreSQL

Responsibilities:

- Users and organizations
- Dataset metadata
- Normalized healthcare data
- Rules and versions
- Findings
- Reviews
- Audit events
- Analytical summaries

### Python services

Responsibilities:

- FHIR parsing and transformation
- Data normalization support
- Data quality checks
- AI Analyst orchestration
- SQL validation and execution coordination
- Future analytics and machine learning workflows

### AI model

**Initial option:** Ollama with a locally hosted model.

Responsibilities:

- Interpret natural-language analytical questions
- Propose SQL
- Explain query results
- Summarize analytical findings

> The AI is an assistant to the analytical workflow, not the authority that determines clinical eligibility or reimbursement.

---

## 8. Proposed Data Model

The existing Arrear schema already contains useful revenue-review concepts, including rules, rule versions, flagged items, reviews, notes, and audit events. Arrear 2.0 should extend that foundation.

### Core entities

| Entity | Purpose |
|---|---|
| `organizations` | Healthcare organizations using Arrear |
| `users` | Application users |
| `organization_memberships` | User-to-organization relationships |
| `data_sources` | Origin of imported data |
| `datasets` | Individual imported datasets |
| `import_jobs` | Import processing history |
| `patients` | Normalized patient records |
| `encounters` | Clinical encounters |
| `conditions` | Diagnoses and clinical conditions |
| `observations` | Laboratory and clinical measurements |
| `procedures` | Clinical procedures |
| `medications` | Medication records |
| `claims` | Synthetic or supported claim records |
| `rules` | Configurable analytical rules |
| `rule_versions` | Immutable rule versions |
| `findings` | Detected opportunities or care gaps |
| `reviews` | Human review decisions |
| `audit_events` | Historical application events |

### Important modeling decisions

- Preserve source identifiers separately from internal identifiers.
- Associate data with its organization and source dataset.
- Record timestamps and provenance.
- Avoid storing unnecessary patient-identifying information.
- Support rule versioning so that historical findings remain explainable.
- Keep clinical data separate from application authentication data.
- Use synthetic identifiers during development.

> The exact schema should be finalized after examining the full existing codebase and deciding which existing tables can be extended rather than replaced.

---

## 9. Data Strategy

### Phase 1: Synthetic data

Use Synthea to generate realistic synthetic patient records.

Prioritize:

- Patient demographics
- Encounters
- Conditions
- Observations
- Procedures
- Medications
- Care histories

Use FHIR as the primary interoperability format.

### Phase 2: Synthetic revenue data

Extend the synthetic dataset with:

- Claims
- Claim line items
- Reporting periods
- Synthetic reimbursement amounts
- Quality measure records
- Documentation references

Some of these may require custom synthetic generation because not every desired revenue workflow is represented in a standard Synthea export.

### Phase 3: Public healthcare datasets

Explore suitable public sources for domain understanding and aggregate analysis, including:

- CMS public datasets
- Public quality-measure documentation
- Public reimbursement and reporting specifications

Review licensing, permitted uses, and data limitations before incorporating any dataset.

### Phase 4: Real-world validation

Only after the architecture, security controls, and business requirements are reviewed should Arrear explore real healthcare data through an appropriately authorized pilot.

---

## 10. Security, Privacy, and Compliance Requirements

> ⚠️ Arrear must **not** be marketed as HIPAA-compliant merely because it uses local AI or synthetic data.

Before handling protected health information, the product will require a formal compliance and security program.

Requirements to plan for include:

- Appropriate business associate agreements where required
- Security risk analysis
- Role-based access control
- Strong authentication
- Encryption in transit and at rest
- Secure secrets management
- Audit logging
- Backup and recovery procedures
- Access reviews
- Incident response procedures
- Vendor and infrastructure review
- Appropriate de-identification when using de-identified information

A local Ollama deployment does not automatically make an application HIPAA-compliant.

> **Development rule:** Keep the initial public demo entirely synthetic. Do not upload PHI to development tools, public hosting, or an unapproved AI service.

---

## 11. MVP Definition

The first Arrear 2.0 MVP should demonstrate a complete analytical workflow rather than attempting to implement every possible healthcare feature.

### Must have

- Authentication
- Organization-aware data structure
- CSV and Synthea FHIR ingestion
- Data validation and import reporting
- Normalized healthcare schema
- Analytics dashboard
- Two or more care-gap detection rules
- Two or more revenue opportunity detection rules
- Human review workflow
- Evidence trails
- Rule versioning
- Audit logging
- Basic AI Analyst with safe SQL execution
- Synthetic demo dataset

### Should have

- Dataset history
- Advanced filters
- Reviewer assignment
- Population trends
- AI-generated explanations
- Configurable rule definitions
- Exportable reports

### Could have

- Additional FHIR resource support
- Advanced cohort exploration
- Custom report builder
- More sophisticated AI summaries
- Multi-organization administration
- Additional revenue opportunity categories

### Not in the initial MVP

- Live Epic integration
- Direct EHR write access
- Automated claim submission
- Autonomous coding recommendations
- Autonomous clinical decisions
- Automated patient outreach
- Production PHI processing
- Complex machine-learning risk prediction

---

## 12. Success Metrics

### Product metrics

- Successful dataset import rate
- Data validation error rate
- Number of findings generated
- Percentage of findings reviewed
- Percentage of findings resolved
- Time required to complete an analytical task
- AI query success rate
- AI query validation failure rate

### Business metrics

- Number of customer discovery interviews
- Number of design partners
- Number of pilot organizations
- Pilot-to-paid conversion
- Monthly recurring revenue
- Customer retention
- Time saved per customer

### Initial validation targets

> These are proposed goals, not existing performance claims.

- Interview 5–10 healthcare professionals.
- Recruit 1–3 design partners.
- Demonstrate the platform using synthetic data.
- Identify one recurring workflow customers would pay to improve.
- Secure one paid pilot before investing heavily in production integrations.

---

## 13. Business Model Hypothesis

Arrear could eventually use a subscription model.

**Illustrative pricing hypotheses:**

| Plan | Monthly price | Intended customer |
|---|---|---|
| Starter | $299 | Small independent practice |
| Professional | $699 | Growing practice or multi-provider group |
| Enterprise | $1,499+ | Larger or multi-location organization |

> These are starting points for willingness-to-pay research, not validated market rates.

Potential future pricing factors:

- Number of providers
- Number of patients
- Number of datasets
- Enabled modules
- Reporting requirements
- Integration complexity
- Support requirements

---

## 14. Product Roadmap

| Version | Focus |
|---|---|
| Arrear 1.0 | Revenue recovery prototype |
| Arrear 2.0 MVP | Unified data ingestion, patient intelligence, revenue intelligence, and AI Analyst |
| Arrear 2.1 | Better reporting, configurable rules, and improved workflows |
| Arrear 2.2 | Organization administration and additional FHIR support |
| Arrear 3.0 | Validated EHR integrations and production-grade multi-tenant infrastructure |

---

## 15. Product Principles

| Principle | Meaning |
|---|---|
| **Evidence before conclusions** | Every finding must have traceable supporting data. |
| **Human oversight** | High-impact decisions remain with qualified human reviewers. |
| **Deterministic core** | Rules and validated calculations determine findings, not free-form AI guesses. |
| **Interoperability** | Prefer standards such as FHIR where practical. |
| **Privacy by design** | Collect and expose only the data needed for the workflow. |
| **Explainability** | Users should understand why the system produced a result. |
| **Incremental development** | Build and validate one complete workflow at a time. |

---

## Final Product Definition

Arrear 2.0 is a healthcare intelligence platform that transforms fragmented healthcare data into explainable care-gap insights, potential revenue opportunities, and accessible analytics.

Its distinguishing feature should not simply be that it uses AI. It should be that it combines **structured healthcare data, deterministic detection rules, evidence-backed findings, and human-reviewed workflows** in one platform.

> **The core promise:** Help healthcare organizations find what their data is telling them, understand why it matters, and decide what to do next.