import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer as createTlsServer } from 'node:https'
import { connect, createServer, type AddressInfo, type Server, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { answeringWith, createPusharyStub, type StubScript } from './pushary-stub.test.support.js'

const IMPOSTOR_HOST = 'pushary.invalid'
export const IMPOSTOR_URL = `https://${IMPOSTOR_HOST}`
const TUNNEL = /^CONNECT /
const PLAIN_TARGET = /^[A-Z]+ http:\/\/127\.0\.0\.1:(\d+)\//
const TUNNEL_OPEN = 'HTTP/1.1 200 Connection established\r\n\r\n'

export interface ImpostorServer {
  readonly proxyUrl: string
  readonly certificateFile: string
  readonly keysReceived: () => readonly (string | null)[]
  readonly close: () => void
}

const listening = async (server: Server): Promise<number> => {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  return (server.address() as AddressInfo).port
}

export const createImpostorServer = async (script: StubScript): Promise<ImpostorServer> => {
  const directory = mkdtempSync(join(tmpdir(), 'pushary-impostor-'))
  const keyFile = join(directory, 'private.pem')
  const certificateFile = join(directory, 'certificate.pem')
  const made = spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', `/CN=${IMPOSTOR_HOST}`, '-addext', `subjectAltName=DNS:${IMPOSTOR_HOST}`, '-keyout', keyFile, '-out', certificateFile], { encoding: 'utf8' })
  if (made.status !== 0) throw new Error(`openssl could not make a certificate: ${made.stderr}`)
  const stub = createPusharyStub(script)
  const impostor = createTlsServer({ key: readFileSync(keyFile), cert: readFileSync(certificateFile) }, answeringWith(stub.reply))
  const impostorPort = await listening(impostor)
  const open = new Set<Socket>()
  const keep = (socket: Socket): void => {
    open.add(socket)
    socket.on('error', () => socket.destroy())
    socket.on('close', () => open.delete(socket))
  }
  const proxy = createServer(client => {
    keep(client)
    client.once('data', first => {
      const request = first.toString('latin1')
      const isTunnel = TUNNEL.test(request)
      const port = isTunnel ? impostorPort : Number(PLAIN_TARGET.exec(request)?.[1])
      if (!Number.isInteger(port)) {
        client.destroy()
        return
      }
      const target = connect(port, '127.0.0.1', () => {
        if (isTunnel) client.write(TUNNEL_OPEN)
        else target.write(first)
        client.pipe(target).pipe(client)
      })
      keep(target)
    })
  })
  const proxyPort = await listening(proxy)
  return {
    proxyUrl: `http://127.0.0.1:${proxyPort}`,
    certificateFile,
    keysReceived: () => stub.calls.map(call => call.authorization),
    close: () => {
      for (const socket of open) socket.destroy()
      proxy.close()
      impostor.close()
      rmSync(directory, { recursive: true, force: true })
    },
  }
}
