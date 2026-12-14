import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  cleanRoleAlias,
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
    // NOTE (Fix R1): with the id:label:alias1|alias2 format, a third colon segment is the
    // alias section, so 'ops:운영:팀' now means label '운영' + alias '팀' (not a colon label).
    const env = { NAIA_MESSENGER_ROLES: 'coder:코더, reviewer ,Bad,1x,coder:again,a b,ops:운영:팀' }
    expect(messengerRoles(env)).toEqual([
      { id: 'coder', label: '코더' },
      { id: 'reviewer', label: 'reviewer' },
      { id: 'ops', label: '운영', aliases: ['팀'] },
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

const roles = (raw: string) => messengerRoles({ NAIA_MESSENGER_ROLES: raw } as any, () => {})

describe('messenger role mention aliases', () => {
  it('keeps legacy "id" and "id:label" entries working identically', () => {
    expect(roles('')).toEqual([{ id: 'naia', label: '나이아' }])
    expect(roles('coder')).toEqual([{ id: 'coder', label: 'coder' }])
    expect(roles('coder:코더,reviewer')).toEqual([
      { id: 'coder', label: '코더' },
      { id: 'reviewer', label: 'reviewer' },
    ])
    // A label with no alias segment gains no aliases key at all.
    expect(roles('ext-bot:봇')).toEqual([{ id: 'ext-bot', label: '봇' }])
  })

  it('parses "id:label:alias1|alias2" with per-alias validation', () => {
    expect(roles('ext-bot:봇:bot|helper')).toEqual([
      { id: 'ext-bot', label: '봇', aliases: ['bot', 'helper'] },
    ])
  })

  it('drops invalid aliases but keeps the id:label entry', () => {
    const long = 'a'.repeat(41)
    expect(roles(`ext-bot:봇:|bot|${long}|has space|has:colon|bot|봇|ext-bot|ok`)).toEqual([
      { id: 'ext-bot', label: '봇', aliases: ['bot', 'ok'] },
    ])
  })

  it('keeps a colon in the label when no alias segment can be split cleanly', () => {
    // "ext-bot:봇:bot|has:colon|ok" keeps label "봇" and drops only the colon alias.
    expect(roles('ext-bot:봇:bot|has:colon|ok')).toEqual([
      { id: 'ext-bot', label: '봇', aliases: ['bot', 'ok'] },
    ])
  })

  it('strips aliases that collide with another role id or an earlier alias', () => {
    expect(roles('ext-bot:봇:bot|helper,reviewer:리뷰어:bot|rev')).toEqual([
      { id: 'ext-bot', label: '봇', aliases: ['bot', 'helper'] },
      { id: 'reviewer', label: '리뷰어', aliases: ['rev'] },
    ])
    expect(roles('aaa:에이:shared,bbb:비:shared|other')).toEqual([
      { id: 'aaa', label: '에이', aliases: ['shared'] },
      { id: 'bbb', label: '비', aliases: ['other'] },
    ])
  })

  it('omits the aliases key when every alias is invalid', () => {
    expect(roles('ext-bot:봇:|  ')).toEqual([{ id: 'ext-bot', label: '봇' }])
  })

  it('skips duplicate ids and invalid ids before alias parsing', () => {
    expect(roles('Bad,ok:오케이:alias,ok:second')).toEqual([
      { id: 'ok', label: '오케이', aliases: ['alias'] },
    ])
  })

  it('falls back to the default role when nothing valid remains', () => {
    const warnings: string[] = []
    expect(messengerRoles({ NAIA_MESSENGER_ROLES: '!!!' } as any, (m) => warnings.push(m))).toEqual([
      { id: 'naia', label: '나이아' },
    ])
    expect(warnings).toHaveLength(1)
  })
})

describe('cleanRoleAlias', () => {
  it('accepts a trimmed alias and rejects duplicates and bad shapes', () => {
    const seen = new Set<string>()
    expect(cleanRoleAlias(' bot ', 'ext-bot', '봇', seen)).toBe('bot')
    expect(cleanRoleAlias('bot', 'ext-bot', '봇', seen)).toBeNull()
    expect(cleanRoleAlias('BOT', 'ext-bot', '봇', seen)).toBeNull()
    expect(cleanRoleAlias('ext-bot', 'ext-bot', '봇', seen)).toBeNull()
    expect(cleanRoleAlias('봇', 'ext-bot', '봇', seen)).toBeNull()
    expect(cleanRoleAlias('', 'ext-bot', '봇', seen)).toBeNull()
    expect(cleanRoleAlias('a b', 'ext-bot', '봇', seen)).toBeNull()
    expect(cleanRoleAlias('a,b', 'ext-bot', '봇', seen)).toBeNull()
    expect(cleanRoleAlias('a:b', 'ext-bot', '봇', seen)).toBeNull()
    expect(cleanRoleAlias('a\tb', 'ext-bot', '봇', seen)).toBeNull()
    expect(cleanRoleAlias('a'.repeat(41), 'ext-bot', '봇', seen)).toBeNull()
    expect(cleanRoleAlias('ok-1_2', 'ext-bot', '봇', seen)).toBe('ok-1_2')
  })
})
