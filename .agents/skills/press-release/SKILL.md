---
name: press-release
description: End-to-end press release workflow covering drafting, journalist research, personalized distribution, result collection, and insight generation. Use when asked for press releases, journalist outreach, or PR distribution.
---

# Press Release — PR Distribution Workflow

## Purpose

Full-cycle PR workflow from press release preparation through journalist distribution, result collection, and post-campaign insights.

## Workflow

### Phase 1: Prepare

1. **Verify press release**: Check the original press release text in the organization's press release repository (the path varies by organization).
2. **Create/update email template**: `scripts/press-release/template.html`
3. **Set subject line**: `scripts/press-release/subject.txt`

### Phase 2: Research Journalists

1. Use WebSearch to find articles on similar topics published within the past month.
2. Collect journalist name, media outlet, email address, and beat/coverage area.
3. Classify contacts into 3 groups in `scripts/press-release/contacts.json`:
   - `priority`: Journalists directly covering the topic (personal email)
   - `general`: Journalists in adjacent beats (personal email)
   - `outlet_general`: General editorial desk email addresses
4. **Verify email addresses**: Check whether the journalist's name matches the email handle (flag any mismatches).

### Phase 3: Personalize & Review

1. `node send.js preview` — Preview all recipients and personalized greetings.
2. Personalization rules:
   - Journalist: `Dear {name}, we noticed your coverage of {note} and are sharing this personalized press release from {SENDER_NAME}.`
   - Editorial desk: `Dear {outlet} Editorial Team, please find our latest press release below.`
   - Include reply contact details.
3. **AI Peer Review** (3 perspectives in parallel):
   - Journalist UX perspective: subject line, personalization, summary, body structure
   - PR specialist perspective: format, newsworthiness, CTA, legal considerations
   - Technical perspective: SMTP, images, spam filters, code quality
4. Incorporate review feedback.

### Phase 4: Test Send

1. `node send.js test` — Send a test email to `TEST_RECIPIENT` (defaults to `SMTP_USER`).
2. Checklist:
   - [ ] Images render properly (logo, body photos)
   - [ ] Personalization tokens substitute cleanly
   - [ ] Mobile rendering looks clean
   - [ ] Not routed to spam/junk folder
   - [ ] SPF/DKIM pass verified (email headers → `Authentication-Results`)

### Phase 5: Send

- **Local**: `node send.js send --delay 30`
- **Cloud**: Execute Cloud Run Job `press-release-send`
- **Scheduled**: Configure Cloud Scheduler (cron + `Asia/Seoul` timezone)
- Immediately pause the Scheduler after sending to prevent duplicate sends.

### Phase 6: Collect Results

Check at 24 hours, 72 hours, and 7 days post-send:

#### 6-1. Delivery Logs
```bash
gcloud logging read "resource.type=cloud_run_job AND resource.labels.job_name=press-release-send" \
  --project project-a8b18af5-b980-43e7-8ec --limit 30 \
  --format="table(timestamp,textPayload)" --freshness=24h
```
- Success/failure counts
- Bounced email addresses → remove or fix in `contacts.json`

#### 6-2. Bounce Check
- Collect undeliverable / delivery failure notifications from the sender inbox.
- Categorize bounce reasons: address not found / mailbox full / spam block.
- Update `contacts.json` (remove invalid addresses, research replacements).

#### 6-3. Coverage Tracking
- WebSearch: `"{organization_name}" site:<outlet-domain>` (24h to 7 days after send).
- Record published article links in `scripts/press-release/results.json`:
```json
{
  "campaign": "2026-04-13-naia-corp-mou",
  "sent": 17, "bounced": 2, "articles": [
    { "outlet": "Outlet Name", "url": "https://example.com/article", "date": "2026-04-14", "journalist": "Journalist Name" }
  ]
}
```

#### 6-4. Auto-Reply Classification
- Out-of-office auto-replies → ignore (count as delivered)
- Sales/advertising auto-replies → normal for general outlet emails, ignore
- Direct journalist replies → requires immediate follow-up (notify owner)

### Phase 7: Insights

| Metric | Calculation / Method |
|--------|----------------------|
| Delivery rate | `(sent - bounced) / sent` |
| Pickup rate | `published articles / sent` |
| Group performance | Which group (`priority` / `general` / `outlet_general`) achieved the highest pickup rate |
| Subject effectiveness | Open tracking unavailable → infer indirectly from pickup rate |
| Contact DB quality | Measured by bounce rate; re-verify DB if > 30% |

Accumulate insights in `scripts/press-release/results.json` and feed them into the next campaign:
- Journalists who published coverage → promote to `priority`
- Bounced addresses → remove or re-research
- Unresponsive general desk emails → research individual journalist emails

## Configuration

This skill stores no organization-specific values in code. Supply them via `.env` (gitignored) or environment variables:

| Variable | Purpose | Default if unset |
|----------|---------|------------------|
| `SMTP_HOST` / `SMTP_PORT` | Outbound mail server | `smtp.gmail.com` / `587` |
| `SMTP_USER` / `SMTP_PASS` | Sender credentials | Cannot send if unset |
| `SENDER_NAME` | `From` display name (also used in greeting) | `Press Office` |
| `SENDER_EMAIL` | `From` address | `SMTP_USER` |
| `CONTACT_EMAIL` | Reply contact shown in body greeting | `SENDER_EMAIL` (omitted if both unset) |
| `TEST_RECIPIENT` | Recipient for `send.js test` | `SMTP_USER` |
| `CLOUD_URL` | Cloud send endpoint | Refuses cloud send and explains why |
| `PRESS_SECRET` | Auth token for cloud endpoint | Empty |

`template.html` and `subject.txt` ship as placeholders. Replace them with your own content before sending. Do not remove the `{{name}}` and `{{greeting}}` tokens in `template.html`, as `send.js` substitutes them at send time.

## Key Files

| File | Purpose |
|------|---------|
| `scripts/press-release/send.js` | Local send script |
| `scripts/press-release/send-cloud.js` | Cloud Run API invoker |
| `scripts/press-release/contacts.json` | Journalist contact database |
| `scripts/press-release/template.html` | HTML email template |
| `scripts/press-release/subject.txt` | Email subject line |
| `scripts/press-release/results.json` | Campaign result log (generated post-send) |
| `scripts/press-release/check-replies.js` | IMAP collector for bounces, replies, and auto-replies |
| `scripts/press-release/sent-log.json` | Duplicate-send prevention lock (auto-generated) |
| `scripts/press-release/.env` | SMTP/IMAP credentials (gitignored) |
| `.claude/hooks/email-send-guard.js` | External email send guard harness |
| Organization press release repository | Source press release document |
| Endpoint at `CLOUD_URL` | Cloud Run API endpoint |

## Cloud Infrastructure

| Resource | Name | Purpose |
|----------|------|---------|
| Cloud Run Job | `press-release-send` | Production send |
| Cloud Run Job | `press-release-test` | Test send |
| Cloud Scheduler | `press-release-MMDD` | Scheduled send trigger |
| GCP Project | `project-a8b18af5-b980-43e7-8ec` | Naia-OS project |
| Region | `asia-northeast3` | Seoul |

## Precautions

- **No duplicate sends**: Pause the Scheduler immediately after sending.
- **Avoid off-hours sends**: 08:30–09:30 KST is recommended (when journalists check email).
- **Verify email addresses**: Confirm mismatches between journalist names and email handles before sending.
- **Spam/junk mitigation**: New domains may land in junk due to low reputation. Include links to your own domain to build domain trust.
- **Unsubscribe link**: Required in the template footer under South Korea's Information and Communications Network Act.
- **Outlet screening**: Explicitly exclude irrelevant outlets or those unsuitable due to business relationships before distribution.

## Operational Lessons from Live Campaigns

| Topic | Details |
|-------|---------|
| Scheduled sends | Cloud Scheduler immediately retries the moment IAM permissions are granted. Separate Job creation from Scheduler creation, and only enable the Scheduler after final review—otherwise emails may go out overnight regardless of the scheduled time. |
| Duplicate sends | Testing retries + dedup against live data causes multiple emails to hit the same recipient. Relying solely on campaign IDs in `sent-log.json` is not enough. |
| **Testing rule** | **Never test against live data (the journalist list).** Use only the `test` command or `--test-only` flag. Violating this rule previously caused duplicate sends to real journalists. |
| Email accuracy | Journalist emails gathered via web search will have bounces. Verify name-to-handle alignment before sending and plan for a normal bounce rate. |
| Junk filtering | A new domain + late-night send + HTML email is frequently flagged as junk. Configure SPF/DKIM first and send during business hours. |
| CID images | CID attachments are not supported on Cloud Run. Reference images via absolute URLs. |
| Send guard harness | Maintain a guard that intercepts outbound send commands and redirects recipients to your own address during testing. |
