/**
 * 登录态保活 WebSocket —— 零依赖的最小 RFC 6455 服务端帧层
 *
 * 只服务 `/api/auth/ws` 一条路径：连接存活 = 会话在线，连接关闭 = 掉线（照抄 FFBox 的 WS 事件）。
 * 不引入 `ws` 包：Service 本来就是 `node:http`，在 `server.on('upgrade')` 里自己完成握手与帧收发即可。
 * Cottontail 0.7.3 实测这条链路可用（探针见 artifacts/e2e/tmp/probe-cottontail-ws.mjs）。
 *
 * ⚠️ 浏览器 WebSocket 不能自定义请求头，sessionId 走 query（与 FFBox / 现有 SSE 同做法）。
 *    握手本身就是一次 HTTP GET，所以鉴权在 upgrade 阶段就能做完，不需要「先连上再验」的窗口。
 * ⚠️ 浏览器协议栈的 ping/pong 由它自己处理，JS 层发不出也读不到；这里只负责应答，
 *    掉线判定完全靠 TCP 的 close 事件，不做应用层心跳（本机 / 局域网下足够了）。
 */

import { createHash } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import * as auth from './auth';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_FRAME_LENGTH = 64 * 1024;

export const SESSION_WS_PATH = '/api/auth/ws';

/** 所有在线的保活连接。退场时统一 destroy，upgrade 过后的裸 socket 不受 closeAllConnections 管 */
const sockets = new Set<Duplex>();

// #region 帧编解码

interface Frame {
	opcode: number;
	fin: boolean;
	payload: Buffer;
}

/** 服务端发的帧不掩码；长度按 RFC 6455 的 7bit / 16bit / 64bit 三档编码 */
function buildFrame(opcode: number, payload: Buffer): Buffer {
	const length = payload.length;
	let header: Buffer;
	if (length < 126) {
		header = Buffer.alloc(2);
		header[1] = length;
	} else if (length < 65536) {
		header = Buffer.alloc(4);
		header[1] = 126;
		header.writeUInt16BE(length, 2);
	} else {
		header = Buffer.alloc(10);
		header[1] = 127;
		header.writeBigUInt64BE(BigInt(length), 2);
	}
	header[0] = 0x80 | opcode;	// FIN + opcode
	return Buffer.concat([header, payload]);
}

/** 从累积缓冲里解析出一个完整帧；数据还不够返回 null */
function parseFrame(buffer: Buffer): { frame: Frame; rest: Buffer } | null {
	if (buffer.length < 2) return null;
	const fin = (buffer[0] & 0x80) !== 0;
	const opcode = buffer[0] & 0x0f;
	let offset = 2;
	let length = buffer[1] & 0x7f;
	if (length === 126) {
		if (buffer.length < 4) return null;
		length = buffer.readUInt16BE(2);
		offset = 4;
	} else if (length === 127) {
		if (buffer.length < 10) return null;
		const big = buffer.readBigUInt64BE(2);
		if (big > BigInt(MAX_FRAME_LENGTH)) throw new Error('WS 帧过长');
		length = Number(big);
		offset = 10;
	}
	// 客户端帧必须掩码（RFC 6455 §5.3），把 4 字节 mask 解掉才是真 payload
	const masked = (buffer[1] & 0x80) !== 0;
	const maskLength = masked ? 4 : 0;
	if (buffer.length < offset + maskLength + length) return null;
	const mask = masked ? buffer.subarray(offset, offset + 4) : null;
	const payload = Buffer.from(buffer.subarray(offset + maskLength, offset + maskLength + length));
	if (mask) {
		for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
	}
	return { frame: { opcode, fin, payload }, rest: buffer.subarray(offset + maskLength + length) };
}

/** 本连接不发业务消息，只需要把协议层的 close / ping 应答掉 */
function handleFrame(socket: Duplex, frame: Frame): void {
	switch (frame.opcode) {
		case 0x8:	// close：回一帧再收尾，浏览器才不会等超时
			socket.write(buildFrame(0x8, Buffer.alloc(0)));
			socket.end();
			break;
		case 0x9:	// ping → pong（浏览器协议栈自动回应我们发的 ping，反之亦然）
			socket.write(buildFrame(0xa, frame.payload));
			break;
		default:	// pong / 文本 / 二进制 / 续帧：忽略。分片重组用不上，保活消息都是单帧短包
			break;
	}
}

// #endregion

// #region 握手与连接管理

/**
 * 处理一次 upgrade。返回 true = 这条请求归本模块管（无论成功失败都由它回了响应）；
 * 返回 false = 不是 `/api/auth/ws`，由调用方决定怎么处置（当前是直接 destroy）。
 */
export function handleSessionUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): boolean {
	const url = new URL(req.url ?? '/', 'http://localhost');
	if (url.pathname !== SESSION_WS_PATH) return false;

	const sessionId = url.searchParams.get('sessionId') ?? '';
	// 无效 Bearer 必须 401，不能回落到匿名管理员放行（见 架构-用户与登录.md 的闸门三条路径）
	const authInfo = sessionId ? auth.resolveAuth(`Bearer ${sessionId}`) : null;
	if (!authInfo) {
		socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
		socket.destroy();
		return true;
	}

	const keyHeader = req.headers['sec-websocket-key'];
	const key = Array.isArray(keyHeader) ? keyHeader[0] : keyHeader;
	if (!key || req.headers.upgrade?.toLowerCase() !== 'websocket') {
		socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
		socket.destroy();
		return true;
	}

	const accept = createHash('sha1').update(key + WS_GUID).digest('base64');
	socket.write('HTTP/1.1 101 Switching Protocols\r\n' +
		'Upgrade: websocket\r\nConnection: Upgrade\r\n' +
		`Sec-WebSocket-Accept: ${accept}\r\n\r\n`);
	sockets.add(socket);

	// TCP 可能拆包，必须累积；head 里可能已经带着第一帧
	let pending: Buffer = head.length > 0 ? Buffer.from(head) : Buffer.alloc(0);
	socket.on('data', (chunk: Buffer) => {
		pending = pending.length === 0 ? Buffer.from(chunk) : Buffer.concat([pending, chunk]);
		try {
			let parsed = parseFrame(pending);
			while (parsed) {
				pending = parsed.rest;
				handleFrame(socket, parsed.frame);
				parsed = parseFrame(pending);
			}
		} catch {
			// 超长帧 / 坏帧：直接掐掉，别让缓冲无限涨
			socket.destroy();
		}
	});
	socket.on('close', () => sockets.delete(socket));
	socket.on('error', () => sockets.delete(socket));
	return true;
}

/** 退场时收掉所有保活连接（upgrade 后的裸 socket 不在 node:http 的连接表里） */
export function closeAllSessionSockets(): void {
	for (const socket of sockets) socket.destroy();
	sockets.clear();
}

// #endregion
