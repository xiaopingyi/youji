import { describe, expect, it } from 'vitest'

import {
  evaluateHostKey,
  findHostKeys,
  fingerprintSha256,
  formatKnownHostEntry,
  parseKnownHosts,
} from '../src/known-hosts'

/** ssh-ed25519 公钥 blob（base64），指纹由 `ssh-keygen -lf` 独立核对。 */
const ED25519_A = 'AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl'
const ED25519_A_FP = 'SHA256:+DiY3wvvV6TuJJhbpZisF/zLDA0zPMSvHdkr4UvCOqU'
const ED25519_B = 'AAAAC3NzaC1lZDI1NTE5AAAAILM+rvN+ot98qgEN796jTiQfZfG1KaT0PtFDJ/XFSqti'
const ED25519_B_FP = 'SHA256:UCUiLr7Pjs9wFFJMDByLgc3NrtdU344OgUM45wZPcIQ'
const RSA_A =
  'AAAAB3NzaC1yc2EAAAADAQABAAABAQC7uZMHoXQScF0CzWFbpIwyS/0TxhYnrIpb47fhYi9fB+5dydavXv5bX0jZyJDpR9g5pfE3rghk76R7gEeGqIW79l0/zyJQ3ElUCXrchHl068ibh0AJ/MjYcMd7gjt6kRm8PUCUYm2wBaI2OeQtUST0/UjdijuDnLzdlI0JHjMLCiVC0i2wTXskAzwDE4JxqoSl9YppIjgr7hC9tMe2p9dQh0lCaK5Se18w09xcJ2s0AiMJrIORkJMRES2Cx66VKh1i+RjX906280Ir/FikcCGAdZNa3+IfKopd2JMU1nThiSQOdqOQtyE9ZSI8MWoJ3x1Luja8Nm8bbanQT0JJ/+Ht'
const RSA_A_FP = 'SHA256:aOypX2yMTtJuNXNAvgWDSVNwp25wcUpFhQcGUi1sP0A'

function documentOf(...lines: string[]): string {
  return `${lines.join('\n')}\n`
}

describe('fingerprintSha256', () => {
  it('formats as SHA256:<base64> without padding', () => {
    const fingerprint = fingerprintSha256(ED25519_A)
    expect(fingerprint).toBe(ED25519_A_FP)
    expect(fingerprint.startsWith('SHA256:')).toBe(true)
    expect(fingerprint).not.toContain('=')
  })

  it('matches ssh-keygen for other key materials', () => {
    expect(fingerprintSha256(ED25519_B)).toBe(ED25519_B_FP)
    expect(fingerprintSha256(RSA_A)).toBe(RSA_A_FP)
  })

  it('ignores surrounding and embedded whitespace', () => {
    expect(fingerprintSha256(`  ${ED25519_A}\n`)).toBe(ED25519_A_FP)
  })

  it('rejects non-base64 input', () => {
    expect(() => fingerprintSha256('not a key!')).toThrow()
  })
})

describe('formatKnownHostEntry', () => {
  it('keeps host alone on port 22', () => {
    expect(formatKnownHostEntry('10.0.0.5', 22, 'ssh-ed25519', ED25519_A)).toBe(
      `10.0.0.5 ssh-ed25519 ${ED25519_A}`,
    )
  })

  it('brackets host and port for non-default ports', () => {
    expect(formatKnownHostEntry('bastion.example.com', 2222, 'ssh-ed25519', ED25519_A)).toBe(
      `[bastion.example.com]:2222 ssh-ed25519 ${ED25519_A}`,
    )
  })

  it('rejects empty host or out-of-range port', () => {
    expect(() => formatKnownHostEntry('  ', 22, 'ssh-ed25519', ED25519_A)).toThrow()
    expect(() => formatKnownHostEntry('h', 0, 'ssh-ed25519', ED25519_A)).toThrow()
    expect(() => formatKnownHostEntry('h', 70000, 'ssh-ed25519', ED25519_A)).toThrow()
  })
})

describe('parseKnownHosts', () => {
  it('parses plain entries with host and port', () => {
    const entries = parseKnownHosts(
      documentOf(
        `10.0.0.5 ssh-ed25519 ${ED25519_A}`,
        `[bastion.example.com]:2222 ssh-rsa ${RSA_A}`,
      ),
    )

    expect(entries).toHaveLength(2)
    expect(entries[0]).toMatchObject({
      line: 1,
      host: '10.0.0.5',
      port: 22,
      keyType: 'ssh-ed25519',
      publicKeyBase64: ED25519_A,
      hashed: false,
    })
    expect(entries[1]).toMatchObject({
      line: 2,
      host: 'bastion.example.com',
      port: 2222,
      keyType: 'ssh-rsa',
    })
  })

  it('skips comments, blank lines and malformed lines', () => {
    const entries = parseKnownHosts(
      [
        '# 这是注释',
        '',
        '   ',
        '   # 缩进注释',
        'only-two-fields ssh-ed25519',
        '@cert-authority 10.0.0.9 ssh-ed25519 ' + ED25519_B,
        `10.0.0.5 ssh-ed25519 ${ED25519_A}`,
      ].join('\n'),
    )

    expect(entries).toHaveLength(1)
    expect(entries[0]?.line).toBe(7)
  })

  it('marks |1| hashed hosts instead of decoding them', () => {
    const entries = parseKnownHosts(
      documentOf(`|1|Zm9vYmFy|c2FsdGVkLWhhc2g= ssh-ed25519 ${ED25519_A}`),
    )

    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({ hashed: true, keyType: 'ssh-ed25519' })
    expect(entries[0]?.host.startsWith('|1|')).toBe(true)
  })

  it('expands comma separated host lists', () => {
    const entries = parseKnownHosts(
      documentOf(`10.0.0.5,node-a,[node-b]:2200 ssh-ed25519 ${ED25519_A}`),
    )

    expect(entries[0]?.hosts).toEqual(['10.0.0.5', 'node-a', '[node-b]:2200'])
    expect(entries[0]?.host).toBe('10.0.0.5')
  })

  it('returns an empty array for an empty document', () => {
    expect(parseKnownHosts('')).toEqual([])
  })
})

describe('findHostKeys', () => {
  const text = documentOf(
    `10.0.0.5 ssh-ed25519 ${ED25519_A}`,
    `10.0.0.5 ssh-rsa ${RSA_A}`,
    `[10.0.0.5]:2222 ssh-ed25519 ${ED25519_B}`,
    `|1|Zm9vYmFy|c2FsdGVkLWhhc2g= ssh-ed25519 ${ED25519_B}`,
  )

  it('returns every plain entry for the host on port 22', () => {
    const found = findHostKeys(text, '10.0.0.5', 22)
    expect(found.map((entry) => entry.keyType)).toEqual(['ssh-ed25519', 'ssh-rsa'])
  })

  it('separates ports and ignores hashed entries', () => {
    const found = findHostKeys(text, '10.0.0.5', 2222)
    expect(found).toHaveLength(1)
    expect(found[0]?.publicKeyBase64).toBe(ED25519_B)
    expect(found.some((entry) => entry.hashed)).toBe(false)
  })

  it('returns nothing for unknown hosts', () => {
    expect(findHostKeys(text, '10.0.0.6', 22)).toEqual([])
  })
})

describe('evaluateHostKey', () => {
  const text = documentOf(
    `10.0.0.5 ssh-ed25519 ${ED25519_A}`,
    `[10.0.0.5]:2222 ssh-ed25519 ${ED25519_A}`,
  )

  it('accepts an unknown host under trust on first use by default', () => {
    const result = evaluateHostKey({
      knownHosts: '',
      host: '10.0.0.5',
      keyType: 'ssh-ed25519',
      publicKeyBase64: ED25519_A,
    })

    expect(result.status).toBe('unknown')
    expect(result.accept).toBe(true)
    expect(result.fingerprint).toBe(ED25519_A_FP)
  })

  it('rejects an unknown host when trust on first use is off', () => {
    const result = evaluateHostKey({
      knownHosts: documentOf(`10.0.0.6 ssh-ed25519 ${ED25519_A}`),
      host: '10.0.0.5',
      keyType: 'ssh-ed25519',
      publicKeyBase64: ED25519_A,
      trustOnFirstUse: false,
    })

    expect(result.status).toBe('unknown')
    expect(result.accept).toBe(false)
    expect(result.entries).toEqual([])
  })

  it('accepts a matching key on the default port', () => {
    const result = evaluateHostKey({
      knownHosts: text,
      host: '10.0.0.5',
      keyType: 'ssh-ed25519',
      publicKeyBase64: ED25519_A,
    })

    expect(result.status).toBe('match')
    expect(result.accept).toBe(true)
    expect(result.entries).toHaveLength(1)
    expect(result.knownKeyTypes).toEqual(['ssh-ed25519'])
  })

  it('accepts a matching key on a custom port', () => {
    const result = evaluateHostKey({
      knownHosts: text,
      host: '10.0.0.5',
      port: 2222,
      keyType: 'ssh-ed25519',
      publicKeyBase64: ED25519_A,
    })

    expect(result.status).toBe('match')
    expect(result.accept).toBe(true)
  })

  it('rejects a changed key of the same type', () => {
    const result = evaluateHostKey({
      knownHosts: text,
      host: '10.0.0.5',
      keyType: 'ssh-ed25519',
      publicKeyBase64: ED25519_B,
    })

    expect(result.status).toBe('mismatch')
    expect(result.accept).toBe(false)
    expect(result.fingerprint).toBe(ED25519_B_FP)
  })

  it('rejects an unseen key type instead of falling back to TOFU', () => {
    const result = evaluateHostKey({
      knownHosts: documentOf(`10.0.0.5 ssh-ed25519 ${ED25519_A}`),
      host: '10.0.0.5',
      keyType: 'ssh-rsa',
      publicKeyBase64: RSA_A,
    })

    expect(result.status).toBe('unknown_key_type')
    expect(result.accept).toBe(false)
    expect(result.knownKeyTypes).toEqual(['ssh-ed25519'])
  })

  it('accepts when one of several same-type keys matches', () => {
    const result = evaluateHostKey({
      knownHosts: documentOf(
        `10.0.0.5 ssh-ed25519 ${ED25519_A}`,
        `10.0.0.5 ssh-ed25519 ${ED25519_B}`,
        `10.0.0.5 ssh-rsa ${RSA_A}`,
      ),
      host: '10.0.0.5',
      keyType: 'ssh-ed25519',
      publicKeyBase64: ED25519_B,
    })

    expect(result.status).toBe('match')
    expect(result.accept).toBe(true)
    expect(result.entries).toHaveLength(3)
    expect(result.knownKeyTypes).toEqual(['ssh-ed25519', 'ssh-rsa'])
  })

  it('treats a hashed-only record as unknown and applies TOFU', () => {
    const result = evaluateHostKey({
      knownHosts: documentOf(`|1|Zm9vYmFy|c2FsdGVkLWhhc2g= ssh-ed25519 ${ED25519_A}`),
      host: '10.0.0.5',
      keyType: 'ssh-ed25519',
      publicKeyBase64: ED25519_A,
    })

    expect(result.status).toBe('unknown')
    expect(result.accept).toBe(true)
    expect(result.entries).toEqual([])
  })
})
