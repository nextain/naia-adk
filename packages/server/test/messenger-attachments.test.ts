import { describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { MAX_ATTACHMENT_BYTES, parseMultipartAttachment, validateAttachment } from '../src/messenger-attachments.js'

describe('messenger attachment validation', () => {
  it.each(['payload.exe', 'a.pdf.exe', 'document.docm', '../safe.txt', '..\\safe.txt', '/safe.txt', 'a%2ftxt.txt', 'evil.constructor', 'evil.toString'])('rejects unsafe name %s', name => {
    expect(() => validateAttachment(name, Buffer.from('hello'))).toThrow()
  })
  it.each(['a.docm', 'b.xlsm', 'c.pptm', 'report.exe.docx', 'report.exe .xlsx', 'sheet.xlsm.xlsx', '..report.xlsx', '.hidden.docx', 'trailing..dot.xlsx'])('rejects unsafe office name %s', name => {
    expect(() => validateAttachment(name, Buffer.from([0x50, 0x4b, 0x03, 0x04]))).toThrow()
  })
  it('rejects size above 25 MB', () => {
    expect(() => validateAttachment('big.txt', Buffer.alloc(MAX_ATTACHMENT_BYTES + 1))).toThrow('25 MB')
  })
  it('rejects extension and magic mismatch', () => {
    expect(() => validateAttachment('fake.png', Buffer.from('%PDF-1.7'))).toThrow('does not match')
    expect(() => validateAttachment('fake.txt', Buffer.from('MZexecutable'))).toThrow('does not match')
    expect(() => validateAttachment('fake.json', Buffer.from('not json'))).toThrow('does not match')
  })
  it.each([
    ['sample.png', Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), 'image/png'],
    ['sample.jpg', Buffer.from([255, 216, 255, 224]), 'image/jpeg'],
    ['sample.webp', Buffer.from('RIFF0000WEBP'), 'image/webp'],
    ['sample.gif', Buffer.from('GIF89a'), 'image/gif'],
    ['sample.pdf', Buffer.from('%PDF-1.7'), 'application/pdf'],
    ['sample.txt', Buffer.from('한글 text'), 'text/plain'],
    ['sample.md', Buffer.from('# title'), 'text/markdown'],
    ['sample.csv', Buffer.from('a,b\n1,2'), 'text/csv'],
    ['sample.json', Buffer.from('{"ok":true}'), 'application/json'],
    ['sample.zip', Buffer.from([80, 75, 5, 6]), 'application/zip'],
  ] as const)('accepts allowlisted %s and hashes bytes', (name, data, mime) => {
    expect(validateAttachment(name, data)).toEqual({ mime, sha256: createHash('sha256').update(data).digest('hex') })
  })
  it.each([
    ['sample.jpeg', Buffer.from([255, 216, 255, 224]), 'image/jpeg'],
    ['sample.xlsx', Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00]), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
    ['sample.xls', Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), 'application/vnd.ms-excel'],
    ['sample.docx', Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00]), 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
    ['sample.doc', Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), 'application/msword'],
    ['sample.pptx', Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00]), 'application/vnd.openxmlformats-officedocument.presentationml.presentation'],
    ['sample.ppt', Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), 'application/vnd.ms-powerpoint'],
    ['sample.hwpx', Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00]), 'application/hwp+zip'],
    ['sample.hwp', Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), 'application/x-hwp'],
    ['sample-hwp3.hwp', Buffer.from('HWP Document File 3.0'), 'application/x-hwp'],
    ['2026.12.15_예산표.xlsx', Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00]), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
    ['1. 출장보고서_v1.2.hwpx', Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00]), 'application/hwp+zip'],
  ] as const)('accepts document %s with signature, MIME and hash', (name, data, mime) => {
    expect(validateAttachment(name, data)).toEqual({ mime, sha256: createHash('sha256').update(data).digest('hex') })
  })
  it.each([
    ['bad.jpeg', Buffer.from('plain text')],
    ['bad.xlsx', Buffer.from('plain text')],
    ['bad.xlsx', Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])],
    ['bad.xlsx', Buffer.from([80, 75, 5, 6])],
    ['bad.docx', Buffer.from('plain text')],
    ['bad.docx', Buffer.from('MZ executable')],
    ['bad.pptx', Buffer.from('%PDF-1.7')],
    ['bad.hwpx', Buffer.from('plain text')],
    ['bad.hwpx', Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])],
    ['bad.xls', Buffer.from([0x50, 0x4b, 0x03, 0x04])],
    ['bad.doc', Buffer.from('plain text')],
    ['bad.ppt', Buffer.from('MZ executable')],
    ['bad.hwp', Buffer.from('MZ executable')],
  ] as const)('rejects spoofed document %s', (name, data) => {
    expect(() => validateAttachment(name, data)).toThrow('does not match')
  })
  it('accepts the exact size boundary', () => {
    expect(validateAttachment('limit.txt', Buffer.alloc(MAX_ATTACHMENT_BYTES, 65)).mime).toBe('text/plain')
  })
  it('parses a binary-preserving multipart file', () => {
    const data = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 255])
    const payload = Buffer.concat([Buffer.from('--abc\r\nContent-Disposition: form-data; name="file"; filename="image.png"\r\nContent-Type: image/png\r\n\r\n'), data, Buffer.from('\r\n--abc--\r\n')])
    expect(parseMultipartAttachment('multipart/form-data; boundary=abc', payload)).toEqual({ name: 'image.png', data })
  })
  it('rejects truncated multipart and multiple files', () => {
    const part = '--abc\r\nContent-Disposition: form-data; name="file"; filename="a.txt"\r\n\r\nhello'
    expect(() => parseMultipartAttachment('multipart/form-data; boundary=abc', Buffer.from(part))).toThrow('Incomplete')
    expect(() => parseMultipartAttachment('multipart/form-data; boundary=abc', Buffer.from(`${part}\r\n${part}\r\n--abc--\r\n`))).toThrow('Exactly one')
  })

  it.each([
    ['voice.webm', Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81]), 'audio/webm'],
    ['voice.ogg', Buffer.from('OggS\x00\x02\x00\x00'), 'audio/ogg'],
    ['voice.m4a', Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x4d, 0x34, 0x41, 0x20]), 'audio/mp4'],
    ['voice.mp4', Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]), 'audio/mp4'],
    ['voice.mp3', Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00]), 'audio/mpeg'],
    ['voice-sync.mp3', Buffer.from([0xff, 0xfb, 0x90, 0x64]), 'audio/mpeg'],
    ['voice.wav', Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt '), 'audio/wav'],
  ] as const)('accepts allowlisted audio %s and hashes bytes', (name, data, mime) => {
    expect(validateAttachment(name, data)).toEqual({ mime, sha256: createHash('sha256').update(data).digest('hex') })
  })

  it('rejects spoofed audio files with 400 AttachmentError', () => {
    for (const [name, data] of [
      ['spoof.webm', Buffer.from('not a webm file')],
      ['spoof.ogg', Buffer.from('not an ogg file')],
      ['spoof.m4a', Buffer.from('not an m4a file')],
      ['spoof.mp3', Buffer.from('not an mp3 file')],
      ['spoof.wav', Buffer.from('RIFF0000WEBP')],
    ] as const) {
      let caught: unknown
      try {
        validateAttachment(name, data)
      } catch (err) {
        caught = err
      }
      expect(caught).toBeInstanceOf(Error)
      expect((caught as { statusCode?: number }).statusCode).toBe(400)
      expect((caught as Error).message).toContain('does not match')
    }
  })
})
