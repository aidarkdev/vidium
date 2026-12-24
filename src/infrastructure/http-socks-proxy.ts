import { once } from 'node:events';
import { createServer, request } from 'node:http';
import { connect, type Socket } from 'node:net';
import { URL } from 'node:url';

function settings(input: string) {
  try {
    const url = new URL(input);
    const port = Number(url.port || 1080);
    const user = Buffer.from(decodeURIComponent(url.username));
    const password = Buffer.from(decodeURIComponent(url.password));
    if (
      !['socks5:', 'socks5h:'].includes(url.protocol) ||
      !url.hostname ||
      !port ||
      url.search ||
      url.hash ||
      (url.pathname && url.pathname !== '/') ||
      !!user.length !== !!password.length ||
      user.length > 255 ||
      password.length > 255
    )
      throw new Error();
    const auth = user.length
      ? Buffer.concat([
          Buffer.from([1, user.length]),
          user,
          Buffer.from([password.length]),
          password,
        ])
      : null;
    return { host: url.hostname.replace(/^\[|\]$/g, ''), port, auth };
  } catch {
    throw new Error('Invalid SOCKS5 configuration');
  }
}

// Read exactly one field, leaving any early tunnel bytes in the socket.
async function read(socket: Socket, size: number) {
  while (!socket.destroyed && !socket.readableEnded) {
    const data = socket.read(size);
    if (data) return data;
    await once(socket, 'readable');
  }
  throw new Error('Incomplete SOCKS5 reply');
}

async function handshake(socket: Socket, auth: Buffer | null, host: string, port: number) {
  const method = auth ? 2 : 0;
  socket.write(Buffer.from([5, 1, method]));
  const hello = await read(socket, 2);
  if (hello[0] !== 5 || hello[1] !== method) throw new Error();
  if (auth) {
    socket.write(auth);
    const reply = await read(socket, 2);
    if (reply[0] !== 1 || reply[1] !== 0) throw new Error();
  }
  // ATYP=3: only the SOCKS server resolves the destination.
  const name = Buffer.from(host);
  socket.write(
    Buffer.concat([
      Buffer.from([5, 1, 0, 3, name.length]),
      name,
      Buffer.from([port >> 8, port & 255]),
    ]),
  );
  const reply = await read(socket, 4);
  if (reply[0] !== 5 || reply[1] !== 0 || reply[2] !== 0) throw new Error();
  const length = reply[3] === 3 ? (await read(socket, 1))[0] : { 1: 4, 4: 16 }[reply[3]];
  if (!length) throw new Error();
  await read(socket, length + 2);
}

/** Loopback-only HTTP GET and HTTPS CONNECT adapter for FFmpeg inputs. */
export async function startHttpSocksProxy(input: string) {
  const proxy = settings(input);
  let tunnelFailed = false;
  const sockets = new Set<Socket>();
  function track(socket: Socket) {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => socket.destroy());
  }

  async function tunnel(client: Socket, host: string, port: number) {
    if (!/^[a-z0-9._-]{1,253}$/i.test(host) || !port || port > 65535) throw new Error();
    const socket = connect(proxy.port, proxy.host);
    track(socket);
    client.on('close', () => socket.destroy(new Error('Client closed')));
    const timeout = setTimeout(() => socket.destroy(new Error('SOCKS timeout')), 10000);
    try {
      await handshake(socket, proxy.auth, host, port);
      return socket;
    } catch {
      tunnelFailed = true;
      socket.destroy();
      throw new Error('SOCKS connection failed');
    } finally {
      clearTimeout(timeout);
    }
  }

  const server = createServer(async (req, res) => {
    if (req.method !== 'GET') {
      res.writeHead(405);
      return res.end();
    }
    const fail = () => {
      if (res.headersSent) return req.socket.destroy();
      res.writeHead(502, { Connection: 'close' });
      res.end();
    };
    try {
      const url = new URL(req.url ?? '');
      if (url.protocol !== 'http:' || url.username || url.password) throw new Error();
      const port = Number(url.port || 80);
      const socket = await tunnel(req.socket, url.hostname, port);
      const headers = { ...req.headers, connection: 'close' };
      for (const key of [
        'host',
        'proxy-authorization',
        'proxy-connection',
        'transfer-encoding',
        'content-length',
      ]) {
        delete headers[key];
      }
      const upstream = request(
        {
          hostname: url.hostname,
          port,
          path: url.pathname + url.search,
          headers,
          createConnection: () => socket,
        },
        (response) => {
          response.on('error', fail);
          res.writeHead(response.statusCode ?? 502, { ...response.headers, connection: 'close' });
          response.pipe(res);
        },
      );
      upstream.on('error', fail);
      upstream.end();
    } catch {
      fail();
    }
  });
  server.on('connection', track);
  server.on('connect', async (req, client, head) => {
    const match = /^([^:]+):(\d{1,5})$/.exec(req.url ?? '');
    if (!match) return client.end('HTTP/1.1 400 Bad Request\r\n\r\n');
    try {
      const socket = await tunnel(client, match[1], Number(match[2]));
      socket.on('close', () => client.destroy());
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) socket.write(head);
      client.pipe(socket).pipe(client);
    } catch {
      client.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    get tunnelFailed() {
      return tunnelFailed;
    },
    url: `http://127.0.0.1:${server.address()?.port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(resolve);
        for (const socket of sockets) socket.destroy(new Error('Proxy stopped'));
      }),
  };
}
