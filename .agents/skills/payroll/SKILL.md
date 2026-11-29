---
name: payroll
description: Generates A4 pay stub PDFs and emails them to each employee from payroll data. Use for payroll-related requests such as "pay stub", "send payroll", or "payroll".
argument-hint: "[YYYY-MM | enter payroll data directly]"
---

# Payroll — Pay Stub PDF Generation + Email Delivery

## Overview

Employee payroll data -> A4 PDF pay stub generation -> Email delivery (Office 365 SMTP)

## Prerequisites

```bash
pip install reportlab
```

## Workflow

### Step 1: Parse Payroll Data

Convert the user-provided payroll data (table, text, etc.) into the following JSON structure:

```json
{
  "year": 2026,
  "month": 3,
  "company": {
    "name": "<YOUR_COMPANY_NAME>",
    "eng_name": "<YOUR_COMPANY_NAME_EN>",
    "biz_no": "<YOUR_BIZ_NO>",
    "ceo": "<YOUR_CEO_NAME>",
    "address": "<YOUR_ADDRESS>"
  },
  "employees": [
    {
      "code": 1,
      "name": "Employee Name",
      "email": "<EMPLOYEE_EMAIL>",
      "hire_date": "2026-03-11",
      "items": {
        "Base Salary": 3000000,
        "Meal Allowance": 135483
      },
      "deductions": {
        "National Pension": 135000,
        "Health Insurance": 111900
      },
      "total_pay": 3135483,
      "total_deduction": 246900,
      "net_pay": 2888583
    }
  ]
}
```

Refer to `docs-business/01. company-info/base-info.md` for company details.

### Step 2: Generate PDFs (dry-run)

First run with `--dry-run` to generate PDFs only for verification:

```bash
python .agents/skills/payroll/scripts/send_payroll.py \
  --data '<JSON>' \
  --output-dir 'docs-business/06. payroll/YYYY-MM/' \
  --dry-run
```

Output directory: `docs-business/06. payroll/{YYYY-MM}/`

### Step 3: User Confirmation (gate)

Show the generated PDF paths to the user and ask for confirmation:
- "Would you like to review the PDFs? I will send the emails once you confirm."
- Proceed to Step 4 after user confirmation.

### Step 4: Send Emails

```bash
python .agents/skills/payroll/scripts/send_payroll.py \
  --data '<JSON>' \
  --output-dir 'docs-business/06. payroll/YYYY-MM/'
```

SMTP authentication:
- `SMTP_USER` environment variable (emails are not sent if unset)
- `SMTP_PASS` environment variable (required)

If missing, inform the user: "Please set the `SMTP_PASS` environment variable."

### Step 5: Report Results

| Employee | Email | PDF | Sent |
|----------|-------|-----|------|
| ... | ... | ... | O/X |

## Error Handling

| Error | Action |
|-------|--------|
| `reportlab` not installed | Instruct user to run `pip install reportlab` |
| `SMTP_PASS` not set | Generate PDFs only via `--dry-run` and prompt user to set the env var |
| Missing font | Instruct user to run `sudo dnf install google-noto-sans-cjk-fonts` |
| Email send failure | Display the error message; generated PDFs are preserved |
