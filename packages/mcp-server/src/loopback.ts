import http from 'http'

const LOOPBACK_HOSTS = ['127.0.0.1', '::1']

/**
 * Bind an HTTP server on IPv4 and IPv6 loopback only.
 * A missing IPv6 stack is ignored. EADDRINUSE rejects the whole call.
 */
export function listenLoopback(
  createServer: () => http.Server,
  port: number,
): Promise<http.Server[]> {
  const servers: http.Server[] = []
  let remaining = LOOPBACK_HOSTS.length
  let failed: NodeJS.ErrnoException | null = null

  return new Promise((resolve, reject) => {
    const finish = () => {
      remaining -= 1
      if (remaining > 0) return
      if (failed) {
        for (const server of servers) {
          server.close()
        }
        reject(failed)
        return
      }
      if (servers.length === 0) {
        const error = new Error(`Failed to bind loopback port ${port}`) as NodeJS.ErrnoException
        error.code = 'EADDRNOTAVAIL'
        reject(error)
        return
      }
      resolve(servers)
    }

    for (const host of LOOPBACK_HOSTS) {
      const server = createServer()
      server.once('error', (err: NodeJS.ErrnoException) => {
        if (err.code !== 'EAFNOSUPPORT' && err.code !== 'EADDRNOTAVAIL') {
          failed = err
        }
        finish()
      })
      server.listen(port, host, () => {
        servers.push(server)
        finish()
      })
    }
  })
}

export function listenHost(
  createServer: () => http.Server,
  port: number,
  host: string,
): Promise<http.Server[]> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(port, host, () => {
      resolve([server])
    })
  })
}

export function closeServers(servers: http.Server[]): void {
  for (const server of servers) {
    try {
      server.close()
    } catch {
      // already closed
    }
  }
}
