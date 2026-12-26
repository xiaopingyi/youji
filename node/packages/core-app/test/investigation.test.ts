import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import type { ToolExecution } from '@ops-agent/core-agent'
import {
  applySchema,
  createRun,
  createSession,
  listRunEvents,
  openDatabase,
  readSchemaFile,
  type DatabaseHandle,
} from '@ops-agent/core-db'

import { readInvestigationState, recordInvestigationEvidence } from '../src/services/investigation'

const handles: DatabaseHandle[] = []
function setup() {
  const handle = openDatabase(':memory:')
  handles.push(handle)
  applySchema(
    handle.sqlite,
    readSchemaFile(fileURLToPath(new URL('../../../../contracts/schema.sql', import.meta.url))),
  )
  const session = createSession(handle.db, { title: 'investigation', projectAliases: ['a'] })
  const run = createRun(handle.db, { sessionId: session.id, question: '排查故障' })
  return { db: handle.db, run }
}
afterEach(() => {
  for (const handle of handles.splice(0)) handle.sqlite.close()
})

describe('investigation evidence ledger', () => {
  it.each([
    { content: 'null' },
    {
      content:
        '{"ok":true,"executed":true,"complete":false,"status":"partial","data":{"items":[1]}}',
    },
    { content: '{"ok":true,"status":"partial"}' },
    { content: '{"ok":true,"executed":false,"data":{"items":[1]}}' },
    { content: '{"ok":true,"data":null}' },
    { content: '{"ok":true}', executed: false },
  ] satisfies ToolExecution[])(
    'keeps incomplete/null/unexecuted evidence unknown: %j',
    (result) => {
      const { db, run } = setup()
      recordInvestigationEvidence(db, run.id, 'cloud_read', { profile: 'a' }, result)
      const state = readInvestigationState(db, run.id)
      expect(state.layers.L0?.status).toBe('unknown')
      expect(state.layers.L0?.evidence).toHaveLength(1)
    },
  )

  it('records TCP timeout as a negative observation, never as reachable', () => {
    const { db, run } = setup()
    recordInvestigationEvidence(
      db,
      run.id,
      'network_probe',
      { target: 'a', ports: [22] },
      {
        content:
          '{"executed":true,"ok":false,"complete":false,"status":"timeout","data":{"ports":[{"port":22,"status":"timeout"}]}}',
        isError: true,
      },
    )
    const state = readInvestigationState(db, run.id)
    expect(state.layers.L1?.status).toBe('unknown')
    expect(state.layers.L1?.evidence).toEqual(['network_probe @a'])
    expect(state.layers.L1?.reason).toContain('timeout')
  })

  it('verifies an actual open port observation', () => {
    const { db, run } = setup()
    recordInvestigationEvidence(
      db,
      run.id,
      'network_probe',
      { target: 'a' },
      {
        content:
          '{"executed":true,"ok":true,"complete":true,"status":"succeeded","data":{"ports":[{"port":22,"status":"open"}]}}',
      },
    )
    expect(readInvestigationState(db, run.id).layers.L1?.status).toBe('verified')
  })

  it('does not classify ordinary log timeout/error text as failed execution', () => {
    const { db, run } = setup()
    recordInvestigationEvidence(
      db,
      run.id,
      'run_shell',
      { host: 'a', command: 'journalctl -u ssh' },
      {
        content: 'Nov 20 sshd: error: client connection timed out\nNov 20 sshd: normal login',
      },
    )
    expect(readInvestigationState(db, run.id).layers.L4?.status).toBe('verified')
    expect(readInvestigationState(db, run.id).gaps).toEqual([])
  })

  it('normalized capability failures create unknown layers and a gap', () => {
    const { db, run } = setup()
    recordInvestigationEvidence(
      db,
      run.id,
      'run_shell',
      { host: 'a', command: 'sudo -n nft list ruleset' },
      {
        content: 'nft: command not found',
        isError: true,
        errorCode: 'capability_unsupported',
      },
    )
    expect(readInvestigationState(db, run.id).layers.L3?.status).toBe('unknown')
    expect(readInvestigationState(db, run.id).gaps).toHaveLength(1)
  })

  it('records layer coverage, network timeout evidence and capability gaps', () => {
    const { db, run } = setup()
    recordInvestigationEvidence(
      db,
      run.id,
      'cloud_read',
      { host: 'a' },
      {
        content: '{"ok":true}',
        isError: false,
      },
    )
    recordInvestigationEvidence(
      db,
      run.id,
      'network_probe',
      { target: 'a' },
      {
        content: '{"executed":true,"status":"timeout"}',
        isError: true,
      },
    )
    recordInvestigationEvidence(
      db,
      run.id,
      'ssh_probe',
      { host: 'a' },
      {
        content: '{"executed":true,"status":"succeeded"}',
        isError: false,
      },
    )
    recordInvestigationEvidence(
      db,
      run.id,
      'run_command',
      { host: 'a', command: 'sudo -n ufw status' },
      { content: 'Status: active', isError: false },
    )
    recordInvestigationEvidence(
      db,
      run.id,
      'docker_ps',
      { host: 'a' },
      {
        content: 'permission denied while trying to connect to the docker API',
        isError: true,
      },
    )
    const state = readInvestigationState(db, run.id)
    expect(state.layers.L0?.status).toBe('verified')
    expect(state.layers.L1?.status).toBe('verified')
    expect(state.layers.L2?.status).toBe('verified')
    expect(state.layers.L3?.status).toBe('verified')
    expect(state.layers.L4?.status).toBe('unknown')
    expect(state.gaps.some((gap) => gap.layer === 'L4')).toBe(true)
    const kinds = listRunEvents(db, run.id).map((event) => event.kind)
    expect(kinds).toContain('investigation_layer')
    expect(kinds).toContain('capability_gap')
  })

  it('successful command on a host verifies L1 reachability', () => {
    const { db, run } = setup()
    recordInvestigationEvidence(
      db,
      run.id,
      'run_shell',
      { host: 'b', command: 'uptime' },
      { content: ' 10:00:00 up 1 day', isError: false },
    )
    expect(readInvestigationState(db, run.id).layers.L1?.status).toBe('verified')
    expect(readInvestigationState(db, run.id).layers.L2?.status).toBe('verified')
  })

  it('does not let a failed follow-up downgrade a verified layer', () => {
    const { db, run } = setup()
    recordInvestigationEvidence(
      db,
      run.id,
      'run_command',
      { host: 'a', command: 'ss -lntp' },
      { content: 'LISTEN 0 128 0.0.0.0:22', isError: false },
    )
    recordInvestigationEvidence(
      db,
      run.id,
      'run_command',
      { host: 'a', command: 'ss -lntp' },
      { content: '未结束', isError: true },
    )
    expect(readInvestigationState(db, run.id).layers.L5?.status).toBe('verified')
  })
})
