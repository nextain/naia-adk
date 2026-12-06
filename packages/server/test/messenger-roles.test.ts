import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  messengerAssistantRoleId,
  messengerRoleIds,
  messengerRoles,
  resolveCompanyAssistantRoleId,
} from '../src/messenger-roles.js'
import { messengerRoleIds as wakeMoveRoleIds } from '../../../scripts/messenger/wake-move.mjs'

describe('messenger roles', () => {
  it('defaults to the naia role when NAIA_MESSENGER_ROLES is unset or blank', () => {
    expect(messengerRoles({})).toEqual([{ id: 'naia', label: '나이아' }])
    expect(messengerRoleIds({ NAIA_MESSENGER_ROLES: '  ' })).toEqual(['naia'])
  })
  it('reads id or id:label, drops bad ids and duplicates', () => {
    const env = { NAIA_MESSENGER_ROLES: 'coder:코더, reviewer ,Bad,1x,coder:again,a b,ops:운영:팀' }
    expect(messengerRoles(env)).toEqual([
      { id: 'coder', label: '코더' },
      { id: 'reviewer', label: 'reviewer' },
      { id: 'ops', label: '운영:팀' },
    ])
  })
  it('falls back to naia with one warning when every entry is invalid', () => {
    const warnings: string[] = []
    const env = { NAIA_MESSENGER_ROLES: 'Coder,리뷰어' }
    expect(messengerRoles(env, (line) => warnings.push(line))).toEqual([{ id: 'naia', label: '나이아' }])
    expect(messengerRoleIds(env, (line) => warnings.push(line))).toEqual(['naia'])
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toMatch(/NAIA_MESSENGER_ROLES/)
    const moveWarnings: string[] = []
    expect(wakeMoveRoleIds(env, (line: string) => moveWarnings.push(line))).toEqual(['naia'])
    expect(moveWarnings).toHaveLength(1)
  })
  it('wake-move reads the same ids as the server', () => {
    const quiet = () => {}
    for (const raw of ['', 'coder:코더, reviewer ,Bad,1x,coder:again,a b,ops:운영:팀', 'Bad,1x']) {
      const env = { NAIA_MESSENGER_ROLES: raw }
      expect(wakeMoveRoleIds(env, quiet)).toEqual(messengerRoleIds(env, quiet))
    }
  })

  it('messengerAssistantRoleId prioritizes env over fallback and validates against roles', () => {
    const roles = [
      { id: 'assistant', label: '비서' },
      { id: 'reviewer', label: '검토' },
    ]
    expect(messengerAssistantRoleId({ NAIA_MESSENGER_ASSISTANT_ROLE: 'assistant' }, roles)).toBe('assistant')
    expect(messengerAssistantRoleId({ NAIA_MESSENGER_ASSISTANT_ROLE: '  reviewer  ' }, roles)).toBe('reviewer')
    expect(messengerAssistantRoleId({ NAIA_MESSENGER_ASSISTANT_ROLE: 'unknown' }, roles)).toBeNull()
    expect(messengerAssistantRoleId({ NAIA_MESSENGER_ASSISTANT_ROLE: '   ' }, roles)).toBeNull()
    expect(messengerAssistantRoleId({}, roles)).toBeNull()
    // Fallback used when env is unset or blank
    expect(messengerAssistantRoleId({}, roles, 'assistant')).toBe('assistant')
    expect(messengerAssistantRoleId({ NAIA_MESSENGER_ASSISTANT_ROLE: '  ' }, roles, '  reviewer  ')).toBe('reviewer')
    // Env takes priority over fallback
    expect(messengerAssistantRoleId({ NAIA_MESSENGER_ASSISTANT_ROLE: 'reviewer' }, roles, 'assistant')).toBe('reviewer')
    // Env set to unknown role does not silently fall back
    expect(messengerAssistantRoleId({ NAIA_MESSENGER_ASSISTANT_ROLE: 'unknown' }, roles, 'assistant')).toBeNull()
    // Fallback not in roles returns null
    expect(messengerAssistantRoleId({}, roles, 'missing_role')).toBeNull()
    // Null or blank fallback returns null
    expect(messengerAssistantRoleId({}, roles, null)).toBeNull()
    expect(messengerAssistantRoleId({}, roles, '   ')).toBeNull()
  })

  it('resolveCompanyAssistantRoleId reads first valid data-company/*/adk-company.json alphabetically', () => {
    expect(resolveCompanyAssistantRoleId(undefined)).toBeNull()
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'naia-assistant-role-'))
    try {
      expect(resolveCompanyAssistantRoleId(tmp)).toBeNull()
      const dc = path.join(tmp, 'data-company')
      fs.mkdirSync(dc, { recursive: true })
      expect(resolveCompanyAssistantRoleId(tmp)).toBeNull()
      // Non-directory files and empty subdirs are safely skipped
      fs.writeFileSync(path.join(dc, '00-readme.txt'), 'ignore me')
      fs.mkdirSync(path.join(dc, '00-empty-dir'), { recursive: true })
      fs.mkdirSync(path.join(dc, '01-broken-json'), { recursive: true })
      fs.writeFileSync(path.join(dc, '01-broken-json', 'adk-company.json'), '{not-json')
      fs.mkdirSync(path.join(dc, '02-invalid-cfg'), { recursive: true })
      fs.writeFileSync(
        path.join(dc, '02-invalid-cfg', 'adk-company.json'),
        JSON.stringify({ schemaVersion: 1, title: 'Bad', messenger: { assistantRoleId: 'INVALID' } }),
      )
      fs.mkdirSync(path.join(dc, '03-no-messenger'), { recursive: true })
      fs.writeFileSync(
        path.join(dc, '03-no-messenger', 'adk-company.json'),
        JSON.stringify({ schemaVersion: 1, title: 'Plain' }),
      )
      fs.mkdirSync(path.join(dc, '04-first-valid'), { recursive: true })
      fs.writeFileSync(
        path.join(dc, '04-first-valid', 'adk-company.json'),
        JSON.stringify({ schemaVersion: 1, title: 'Tenant A', messenger: { assistantRoleId: 'assistant' } }),
      )
      fs.mkdirSync(path.join(dc, '05-second-valid'), { recursive: true })
      fs.writeFileSync(
        path.join(dc, '05-second-valid', 'adk-company.json'),
        JSON.stringify({ schemaVersion: 1, title: 'Tenant B', messenger: { assistantRoleId: 'reviewer' } }),
      )
      expect(resolveCompanyAssistantRoleId(tmp)).toBe('assistant')
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })
})
