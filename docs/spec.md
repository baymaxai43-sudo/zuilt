# ZUILT
## Complete Project Scope & Rebuild Specification

**Document type:** Product and Technical Implementation Scope  
**Project:** ZUILT — AI Career and Opportunity Automation Platform  
**Version:** 2.0 — Fresh Rebuild  
**Status:** Approved scope for implementation

---

# 1. PROJECT OVERVIEW

ZUILT is an AI-powered career and opportunity automation platform that helps individuals discover opportunities, prepare applications, communicate with potential employers or clients, and manage their job and gig acquisition processes.

ZUILT is not simply a job board, CV builder, chatbot, or workflow automation tool.

It is an intelligent execution platform that understands a user's professional identity, objectives, preferences, constraints, and experience, then uses that information to execute personalized opportunity-seeking campaigns.

The platform should operate like an intelligent career assistant with autonomous specialist agents working in the background.

The user interacts primarily with ZUILT's central assistant. Specialist agents are selected and coordinated automatically based on the task.

## Core product promise

**Tell ZUILT what you want to achieve. ZUILT understands your situation, asks for missing information, creates an execution strategy, finds relevant opportunities, and helps you pursue them.**

---

# 2. PRODUCT OBJECTIVES

The platform must:

1. Allow users to create and manage multiple workspaces.
2. Maintain independent professional context within each workspace.
3. Allow users to upload and manage multiple CVs.
4. Associate CVs with specific professional roles and campaigns.
5. Allow users to create opportunity-seeking campaigns.
6. Discover real jobs, gigs, and other relevant opportunities.
7. Research opportunities and evaluate their suitability.
8. Tailor applications using relevant user information.
9. Manage communication and follow-up workflows.
10. Ask clarification questions whenever important information is missing.
11. Maintain persistent context and execution history.
12. Coordinate specialist AI agents in the background.
13. Provide transparent execution status and meaningful results.
14. Support a credit-based monetization system.

---

# 3. CORE PRODUCT ARCHITECTURE

ZUILT must be built around five fundamental entities:

1. User
2. Workspace
3. Professional Identity
4. Campaign
5. Execution

## 3.1 User

Represents the authenticated individual.

A user can:
- Register and log in.
- Belong to multiple workspaces.
- Create workspaces.
- Join workspaces through invitations.
- Manage account preferences.
- Manage subscription and credit information.
- Access their authorized professional information.

## 3.2 Workspace

A workspace is the primary organizational boundary of the application.

A user must create or join at least one workspace after registration before accessing the main application.

A workspace contains:
- Workspace members and roles.
- Professional profiles.
- CV library.
- Portfolio information.
- Campaigns.
- Agent conversations and context.
- Execution history.
- Integrations and permissions.
- Workspace-level settings.

Workspace data must be strictly isolated.

A user switching workspaces must only see the information belonging to the selected workspace and information they are explicitly authorized to access.

## 3.3 Professional Identity

Each workspace should maintain a professional identity representing the individual or professional persona being used for opportunity seeking.

It should contain:
- Name and professional summary.
- Skills and competencies.
- Work experience.
- Education.
- Certifications.
- Portfolio information.
- GitHub and other professional links.
- Projects.
- Career preferences.
- Experience level.
- Employment preferences.

The system must distinguish verified or user-provided facts from AI-inferred information.

The user must be able to review and correct extracted information.

## 3.4 Campaign

A campaign is an independent opportunity-seeking objective.

Campaigns are targets, not merely collections of automation steps.

Example:

**Frontend Developer — Remote — United Kingdom**

Campaign attributes:
- Campaign name.
- Target role.
- Target industry.
- Target location.
- Remote, hybrid, or onsite preference.
- Employment type.
- Experience level.
- Salary expectations.
- Target companies, if applicable.
- Excluded companies or industries.
- Required skills.
- Preferred skills.
- Selected CV.
- Additional instructions.
- Campaign status.
- Execution settings.

Each campaign must have its own:
- Context.
- Preferences.
- Workflow.
- Opportunity history.
- Application history.
- Execution records.
- Follow-up records.

Campaign context must not automatically leak into another campaign.

The campaign should adapt its workflow based on the objective.

## 3.5 Execution

An execution represents an actual task or workflow performed by ZUILT.

Examples:
- Discover relevant opportunities.
- Research a company.
- Evaluate a job.
- Analyze a portfolio.
- Tailor a CV.
- Draft an application.
- Prepare an email.
- Execute an approved application.
- Schedule a follow-up.

Execution must support:
- Queued.
- Running.
- Waiting for user input.
- Waiting for approval.
- Completed.
- Failed.
- Cancelled.
- Retrying.

Every execution must have a traceable history.

---

# 4. USER EXPERIENCE AND INTERFACE

The interface must be modern, clean, responsive, professional, and easy to understand.

The product must not feel like a complicated enterprise dashboard.

## 4.1 Workspace switcher

The workspace selector must be positioned prominently near the top of the main application navigation.

It must be a dropdown.

The dropdown should:
- Display the current workspace.
- List available workspaces.
- Allow workspace switching.
- Provide a create-workspace action.
- Provide workspace settings where authorized.

Switching workspaces must update the application context without requiring a complete logout.

## 4.2 Main navigation

Recommended navigation:

- Overview
- Agent
- Campaigns
- CV Library
- Opportunities
- Applications
- Activity
- Integrations
- Billing
- Workspace Settings

Navigation should remain consistent throughout the application.

## 4.3 Overview dashboard

The overview should provide:
- Active campaigns.
- Opportunities discovered.
- Opportunities awaiting review.
- Applications prepared.
- Applications submitted.
- Pending approvals.
- Upcoming follow-ups.
- Credit balance.
- Recent agent activity.

Display meaningful information, not decorative statistics.

## 4.4 Agent interface

The agent interface is the central interaction point.

Users must be able to:
- Send messages.
- Ask questions.
- Request actions.
- Review agent responses.
- Answer clarification questions.
- Approve or reject proposed actions.
- Review execution progress.
- View completed results.

The agent should retain relevant conversational context.

The interface should support:
- Rich text.
- Links.
- Opportunity cards.
- CV references.
- Approval controls.
- Progress indicators.
- Execution status.
- Clarification prompts.

Specialist agent conversations must not be exposed as separate user-facing chats.

The user should see the central ZUILT assistant and relevant activity summaries.

## 4.5 Campaign interface

Campaign cards should display:
- Target role.
- Target location.
- Campaign status.
- Selected CV.
- Number of opportunities discovered.
- Applications prepared.
- Last execution activity.

Users should be able to create, edit, pause, resume, archive, and delete campaigns according to permissions and execution safety rules.

## 4.6 CV Library

Users should be able to:
- Upload PDFs and supported document formats.
- View uploaded CVs.
- Rename CVs.
- Delete CVs.
- Add descriptions.
- Associate CVs with professional roles.
- Associate CVs with campaigns.
- Upload updated versions.

The system must preserve original uploaded files and maintain version history where appropriate.

The AI must extract structured information from uploaded CVs.

Extraction must include:
- Contact and professional information.
- Skills.
- Employment history.
- Education.
- Projects.
- Certifications.
- Achievements.
- Relevant experience.

Extraction must not invent missing facts.

The user must be able to inspect and correct extracted information.

## 4.7 Responsive design

The platform must work on:
- Desktop.
- Laptop.
- Tablet.
- Mobile browsers.

Desktop is the primary initial design target, but mobile usability must not be neglected.

---

# 5. REGISTRATION AND ONBOARDING

The registration process must be simple.

After successful registration:

1. Authenticate the user.
2. Check whether the user belongs to a workspace.
3. If no workspace exists, require workspace creation.
4. If a workspace invitation exists, allow the user to join.
5. Initialize workspace context.
6. Start professional onboarding.
7. Allow the user to upload a CV immediately or skip it.
8. Introduce the central ZUILT assistant.

Workspace creation is mandatory before entering the main workspace experience.

Professional onboarding should be progressive, not an unnecessarily long form.

The user should be able to provide information through conversation with ZUILT.

---

# 6. INTELLIGENT CONTEXT AND CLARIFICATION ENGINE

This is one of the most important components of ZUILT.

ZUILT must never assume that it has all the information necessary to execute a task correctly.

Before execution, the system must evaluate available context.

Sources of context include:
- User-provided information.
- Workspace professional identity.
- CV library.
- Portfolio extraction.
- Campaign configuration.
- Previous conversations.
- Explicitly saved preferences.
- Authorized connected integrations.

## 6.1 Context assessment

For every meaningful task, the agent should:

1. Understand the requested objective.
2. Identify the required information.
3. Retrieve relevant existing context.
4. Identify missing or contradictory information.
5. Determine whether missing information blocks execution.
6. Ask the user only necessary clarification questions.
7. Save reusable answers in the correct context.
8. Continue execution when requirements are satisfied.

## 6.2 Clarification examples

If a user wants to apply for a job but has not specified the desired salary, ZUILT should ask when salary expectations materially affect the application.

If a portfolio link is supplied, ZUILT should extract relevant professional information and request permission to retain and reuse that information where appropriate.

If the user has multiple CVs, ZUILT should select the campaign-associated CV or ask the user to choose if there is no suitable selection.

## 6.3 Context ownership

Every stored fact must have a context scope.

Possible scopes:
- User.
- Workspace.
- Professional identity.
- Campaign.
- Execution.

The system must not automatically promote campaign-specific information into global workspace memory.

The user must be able to inspect and correct saved information.

## 6.4 Context quality

Store information with:
- Source.
- Scope.
- Creation timestamp.
- Confidence where AI-inferred.
- Verification status.
- Expiration or review policy where appropriate.

Never treat uncertain AI inferences as verified facts.

---

# 7. PORTFOLIO INTELLIGENCE

Users must be able to submit portfolio URLs.

The portfolio extraction system should:

1. Validate the URL.
2. Fetch accessible pages through a suitable crawling service.
3. Extract relevant professional information.
4. Identify skills, technologies, projects, experience, and achievements.
5. Organize extracted information into structured records.
6. Detect duplicates.
7. Save only useful information after appropriate user authorization.
8. Report extraction failures clearly.

Portfolio information must be reusable across campaigns only after appropriate user confirmation.

When another campaign needs portfolio information, ZUILT should ask whether the previously stored information may be used if reuse has not already been authorized.

The system must respect website access restrictions and defend against malicious webpage instructions.

---

# 8. OPPORTUNITY DISCOVERY

ZUILT must discover real opportunities rather than generate imaginary listings.

Supported opportunity categories:
- Full-time employment.
- Part-time employment.
- Contract work.
- Freelance gigs.
- Remote opportunities.
- Other configurable professional opportunities.

Discovery should use suitable search providers and integrations.

Initial technology options:
- Web search APIs.
- Firecrawl for crawling and extraction.
- Search-engine result providers.
- Approved job APIs where available.

The discovery process must:
1. Understand the campaign target.
2. Search relevant sources.
3. Retrieve opportunity details.
4. Validate source URLs.
5. Normalize opportunity information.
6. Detect duplicate opportunities.
7. Extract requirements.
8. Evaluate campaign suitability.
9. Store results with source attribution.

Opportunity records should include:
- Title.
- Company or client.
- Description.
- Location.
- Employment type.
- Salary where available.
- Required skills.
- Application URL.
- Source.
- Date discovered.
- Deadline where available.
- Matching score.
- Match explanation.
- Status.

Do not fabricate missing opportunity information.

---

# 9. OPPORTUNITY MATCHING AND APPLICATION INTELLIGENCE

The matching engine should evaluate opportunities using:
- Skills.
- Experience.
- Qualifications.
- Campaign preferences.
- Location.
- Employment type.
- Salary requirements.
- CV relevance.
- Other campaign-specific constraints.

The matching engine must explain:
- Why the opportunity matches.
- Which requirements the user satisfies.
- Which requirements are missing.
- Potential weaknesses.
- Whether the opportunity is worth pursuing.

AI-generated matching scores must not be presented as objective guarantees.

## Application preparation

For suitable opportunities, ZUILT should:
- Select the relevant CV.
- Analyze the job description.
- Identify relevant user experience.
- Recommend CV improvements.
- Generate tailored application content.
- Draft cover letters.
- Draft outreach messages.
- Prepare application answers where information is available.

The system must never invent professional experience, qualifications, or achievements.

---

# 10. AGENT ORCHESTRATION

ZUILT must use a central orchestrator with specialist agents.

The central assistant is responsible for understanding the task, planning, routing, and coordinating execution.

Specialist agents should operate in the background.

Recommended specialist roles:

1. Discovery Agent — Finds opportunities.
2. Research Agent — Investigates companies and clients.
3. Portfolio Agent — Extracts professional information.
4. CV Intelligence Agent — Analyzes and improves CVs.
5. Matching Agent — Evaluates opportunity suitability.
6. Application Agent — Prepares applications.
7. Communication Agent — Drafts emails and messages.
8. Follow-up Agent — Tracks and prepares follow-ups.
9. Context Agent — Retrieves and evaluates relevant context.

The orchestrator must select the appropriate specialist based on the task.

Do not invoke every specialist for every task.

Specialists must have clearly defined:
- Responsibilities.
- Inputs.
- Outputs.
- Permissions.
- Tool access.
- Failure handling.
- Context boundaries.

Specialist conversations and internal reasoning must not be exposed in the main user interface.

Only relevant progress summaries and final results should be shown.

## AI provider strategy

Initial testing must use Gemini only.

OpenAI integration may exist as an optional future provider but must not be invoked as a fallback during Gemini-only testing.

Provider selection must be centralized and configurable.

The system should support model substitution without rewriting business logic.

---

# 11. COMMUNICATION AND APPLICATION EXECUTION

ZUILT should prepare and manage communications.

Supported operations may include:
- Email drafting.
- Application message preparation.
- Outreach.
- Follow-up drafting.
- Application form assistance.

Potential integrations:
- Gmail.
- Outlook.
- Other approved email providers.
- Job platform integrations where officially supported.

## Approval requirements

The system must distinguish between:

**Preparation**
- Drafting messages.
- Preparing applications.
- Filling permitted forms.
- Recommending next steps.

**External execution**
- Sending emails.
- Submitting applications.
- Sending messages.
- Taking actions that represent the user externally.

External execution requires explicit user authorization unless the user has configured a clearly defined and safe automation permission.

Approval records must include:
- Action.
- Destination.
- Content or payload summary.
- User authorization.
- Timestamp.
- Execution result.

The system must avoid duplicate submissions and duplicate communications.

---

# 12. INTEGRATIONS

Create a centralized integration framework.

It should support:
- OAuth connections.
- Secure credential storage.
- Connection status.
- Permission management.
- Token refresh.
- Revocation.
- Integration health checks.

Potential integrations:
- Gmail.
- Outlook.
- Google Drive.
- GitHub.
- Firecrawl.
- Search providers.
- Other approved opportunity sources.

Do not build integrations as scattered provider-specific code throughout the application.

Use reusable adapters and centralized authorization handling.

Never expose access tokens, API keys, or refresh tokens to the frontend.

---

# 13. DURABLE EXECUTION ENGINE

Background execution is essential.

Tasks must not depend on a browser tab remaining open.

Implement:
- Persistent job records.
- Queue-based processing.
- Retry policies.
- Idempotency.
- Execution locks.
- Failure recovery.
- Timeout handling.
- Cancellation.
- Progress tracking.
- Audit logs.

Every meaningful background task must be traceable.

The system must recover gracefully after service restarts.

Use an architecture appropriate for the chosen database and queue infrastructure.

---

# 14. CREDITS AND MONETIZATION

ZUILT should support a credit-based billing system.

Users may consume credits for:
- Opportunity discovery.
- Advanced research.
- CV analysis.
- Application generation.
- Portfolio analysis.
- Communication workflows.
- Other premium operations.

The system must support:
- Credit balances.
- Credit transactions.
- Usage history.
- Pricing configuration.
- Plans.
- Payments.
- Refund or adjustment records.
- Usage limits.

Credit deduction must be transactional.

Never charge users twice for a single idempotent operation.

Pricing should be configurable without changing application business logic.

Payment provider integration should be implemented through a reusable billing layer.

---

# 15. DATA MODEL

Design a normalized relational database.

Core entities should include:

- users
- user_profiles
- workspaces
- workspace_members
- workspace_invitations
- professional_identities
- professional_facts
- cvs
- cv_versions
- portfolio_sources
- portfolio_projects
- campaigns
- campaign_context
- opportunities
- opportunity_sources
- opportunity_matches
- applications
- application_documents
- conversations
- messages
- context_records
- agent_definitions
- agent_executions
- execution_steps
- background_jobs
- approvals
- integrations
- integration_credentials
- followups
- credit_accounts
- credit_transactions
- subscriptions
- payment_transactions
- audit_logs

Use migrations for every schema change.

Enforce workspace isolation at the database layer where possible.

Use foreign keys, indexes, uniqueness constraints, and appropriate transactional operations.

Do not rely exclusively on frontend filtering for authorization.

---

# 16. SECURITY AND PRIVACY

Security is a core requirement.

Implement:
- Secure authentication.
- Workspace-level authorization.
- Role-based permissions.
- Database-level access policies.
- Secure file storage.
- Signed upload/download URLs where appropriate.
- Secret management.
- OAuth security.
- Input validation.
- Rate limiting.
- SSRF protection for portfolio URLs.
- Prompt injection defenses.
- Audit logging.
- Sensitive data redaction.

Never expose secrets in:
- Frontend bundles.
- Browser logs.
- API responses.
- Agent conversations.
- Error messages.

All external content must be treated as untrusted input.

---

# 17. RECOMMENDED TECHNICAL ARCHITECTURE

The architecture should be modular and maintainable.

Suggested stack:

**Frontend**
- Next.js.
- TypeScript.
- Tailwind CSS.
- Accessible component system.
- Responsive application layout.

**Backend**
- Next.js API or a dedicated TypeScript backend.
- Modular service architecture.
- Typed API contracts.
- Centralized validation and authorization.

**Database**
- PostgreSQL.
- Supabase Auth and database capabilities where appropriate.
- Row Level Security.
- Database migrations.

**Storage**
- Private object storage for CVs and documents.

**AI**
- Gemini API.
- Central model/provider abstraction.
- Structured outputs.
- Tool calling.
- Agent orchestration.

**Background processing**
- Durable queue and worker architecture.
- Persistent execution state.
- Retry and recovery mechanisms.

**External services**
- Firecrawl.
- Search providers.
- Email integrations.
- Payment provider.

Hark may recommend improvements to this stack, but must document architectural changes and explain their impact before implementation.

---

# 18. MILESTONE IMPLEMENTATION PLAN

Build the project in the following order.

## M1 — Foundation and Architecture

Deliver:
- Repository structure.
- Application configuration.
- Database foundation.
- Environment variable validation.
- API structure.
- Logging.
- Error handling.
- CI checks.
- Architecture documentation.

Completion:
- Applications start correctly.
- Database connects.
- Migrations run.
- Type checks and linting pass.
- No secrets are committed.

## M2 — Authentication and Workspace Creation

Deliver:
- Registration.
- Login.
- Logout.
- Session management.
- Workspace creation.
- Workspace invitations.
- Initial onboarding.

Completion:
- New users can register.
- Users without workspaces must create or join one.
- Workspace membership is validated server-side.

## M3 — Workspace Management

Deliver:
- Workspace dropdown.
- Workspace switching.
- Workspace settings.
- Member management.
- Role-based authorization.
- Workspace isolation.

Completion:
- Users can switch between workspaces.
- Data remains isolated.
- Unauthorized workspace access is rejected by the backend and database policies.

## M4 — Professional Identity and CV Library

Deliver:
- Professional profile.
- CV upload.
- CV extraction.
- CV versioning.
- Portfolio links.
- Portfolio extraction.
- User review and correction.

Completion:
- Multiple CVs can be stored.
- Extracted facts are traceable.
- Failed extraction does not corrupt existing records.
- Users control how professional information is reused.

## M5 — Campaign Management

Deliver:
- Campaign creation.
- Target role and location.
- Campaign preferences.
- CV association.
- Campaign-specific context.
- Campaign lifecycle management.

Completion:
- Campaigns are independent.
- Each campaign has a clear target.
- Campaign-specific CV selection works.
- Campaign settings persist correctly.

## M6 — Central Agent and Context Intelligence

Deliver:
- Agent chat interface.
- Conversation persistence.
- Context retrieval.
- Missing-information detection.
- Clarification questions.
- Context storage and review.
- Gemini integration.

Completion:
- Agent can retrieve authorized workspace information.
- Agent asks necessary questions.
- Answers are saved at the correct scope.
- Missing information is never silently fabricated.
- Gemini is the only active test provider.

## M7 — Agent Orchestration

Deliver:
- Central orchestrator.
- Specialist registry.
- Task routing.
- Specialist execution.
- Context boundaries.
- Progress reporting.

Completion:
- Appropriate specialists are selected.
- Specialists operate in the background.
- User sees central assistant activity.
- Failed specialists do not crash unrelated tasks.

## M8 — Opportunity Discovery and Research

Deliver:
- Search integration.
- Opportunity ingestion.
- Normalization.
- Deduplication.
- Company research.
- Campaign-based matching.

Completion:
- Real opportunity sources are recorded.
- Duplicate opportunities are detected.
- Matching explanations are available.
- Invalid or unverifiable listings are handled safely.

## M9 — Application Intelligence and Approvals

Deliver:
- CV tailoring.
- Cover letter generation.
- Application drafting.
- Communication drafting.
- Approval interface.
- Application tracking.

Completion:
- Applications use the correct campaign context.
- Generated claims are grounded in user information.
- External actions require authorization.
- Approval and rejection are auditable.

## M10 — Integrations and Durable Execution

Deliver:
- OAuth integrations.
- Email connectivity.
- Background queue.
- Durable execution.
- Retry mechanisms.
- Follow-up management.
- Execution recovery.

Completion:
- Jobs survive application restarts.
- Duplicate actions are prevented.
- Failed jobs can recover.
- External integrations are permission-controlled.

## M11 — Credits and Billing

Deliver:
- Credit ledger.
- Usage tracking.
- Plans.
- Payment integration.
- Billing history.
- Transactional deductions.

Completion:
- Credits are deducted accurately.
- Duplicate charges are prevented.
- Payment status is reconciled.
- Users can inspect their usage.

## M12 — Analytics, Security, and Launch Readiness

Deliver:
- Analytics.
- Operational monitoring.
- Security review.
- Performance optimization.
- Full regression testing.
- User documentation.
- Production readiness review.

Completion:
- Critical authorization tests pass.
- Workspace isolation is verified.
- Background execution recovery is tested.
- Payment and approval flows are verified.
- Critical defects are resolved.
- Deferred external-integration tests are explicitly documented.

---

# 19. DEVELOPMENT RULES FOR HARK

These rules are mandatory.

1. Inspect the entire existing working environment before creating files or changing infrastructure.
2. Treat this specification as the primary product requirements document.
3. Build incrementally in milestones.
4. Do not skip milestones.
5. Do not implement later features prematurely in ways that damage the architecture.
6. Maintain a clear separation between frontend, backend, database, integrations, and workers.
7. Use migrations for database changes.
8. Never hardcode secrets.
9. Do not introduce mock data as if it were production data.
10. Do not claim an integration works without testing it.
11. When credentials are unavailable, implement the integration interface and document the missing configuration.
12. Every milestone must have automated tests.
13. Run lint, type checks, tests, and builds before marking a milestone complete.
14. Maintain an implementation log.
15. Update architecture and API documentation.
16. Preserve backward compatibility where applicable.
17. Do not delete production resources without explicit authorization.
18. Do not silently change approved product decisions.
19. Record deferred tests and unresolved requirements.
20. Report the exact files, migrations, tests, and deliverables completed.

## Milestone reporting format

At the end of each milestone, provide:

- Milestone objective.
- Features implemented.
- Database changes.
- API changes.
- Frontend changes.
- Integrations added.
- Tests executed.
- Test results.
- Deferred tests.
- Known limitations.
- Remaining work.
- Completion status.

A milestone is not complete merely because its interface exists.

---

# 20. OUT OF SCOPE FOR INITIAL RELEASE

Do not allow unrelated features to delay the core platform.

Initially exclude:
- A public job marketplace.
- Social networking.
- Public user profiles and feeds.
- A recruitment marketplace.
- Unrestricted autonomous messaging.
- Guaranteed job placement.
- Unverified job listings.
- Complex enterprise HR systems.
- Native mobile applications.

These can be considered in future product phases.

---

# 21. DEFINITION OF A SUCCESSFUL ZUILT RELEASE

A user should be able to:

1. Register.
2. Create a workspace.
3. Switch between workspaces.
4. Build a professional identity.
5. Upload multiple CVs.
6. Create a campaign targeting a role and location.
7. Associate the correct CV with the campaign.
8. Talk to ZUILT about the objective.
9. Answer clarification questions.
10. Allow ZUILT to discover real opportunities.
11. Review matching explanations.
12. Prepare tailored applications.
13. Approve external actions.
14. Track applications and follow-ups.
15. Review execution history and credit usage.

The central assistant must understand the relationship between the user, workspace, professional identity, CV, and campaign.

The system must be secure, persistent, auditable, and reliable.

---

# FINAL PRODUCT PRINCIPLE

ZUILT should feel like one intelligent assistant that understands the user's professional goals and coordinates all the necessary work to help achieve them.

The user should not need to understand agents, orchestration, queues, integrations, or technical workflows.

They should simply tell ZUILT what they want, provide missing information when asked, approve important actions, and see meaningful progress.

**Build the infrastructure to make that experience genuinely work. Do not build a convincing-looking demo that cannot execute the promised tasks.**