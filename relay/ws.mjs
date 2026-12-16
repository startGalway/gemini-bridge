// Minimal RFC 6455 WebSocket server-side implementation (text frames only).
// Written against Node's built-in modules so the bridge needs no npm install.

import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_FRAME = 32 * 1024 * 1024; // 32 MiB safety cap per message

export function acceptKey(key) {
  return crypto.createHash('sha1').update(key + GUID).digest('base64');
}

export class MiniWebSocket extends EventEmitter {
  constructor(socket) {
    super();
    this.socket = socket;
    this.buffer = Buffer.alloc(0);
    this.fragments = [];
    this.fragmentOpcode = 0;
    this.closed = false;
    socket.setNoDelay(true);
    socket.on('data', (chunk) => this._onData(chunk));
    socket.on('close', () => this._finalizeClose());
    socket.on('end', () => this._finalizeClose());
    socket.on('error', (err) => {
      if (this.listenerCount('error') > 0) this.emit('error', err);
    });
  }

  _finalizeClose() {
    if (this.closed) return;
    this.closed = true;
    this.emit('close');
  }

  _onData(chunk) {
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    for (;;) {
      const buf = this.buffer;
      if (buf.length < 2) return;
      const fin = (buf[0] & 0x80) !== 0;
      const opcode = buf[0] & 0x0f;
      const masked = (buf[1] & 0x80) !== 0;
      let len = buf[1] & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (buf.length < 10) return;
        const big = buf.readBigUInt64BE(2);
        if (big > BigInt(MAX_FRAME)) { this.close(1009, 'message too big'); return; }
        len = Number(big);
        offset = 10;
      }
      if (len > MAX_FRAME) { this.close(1009, 'message too big'); return; }
      let maskKey = null;
      if (masked) {
        if (buf.length < offset + 4) return;
        maskKey = buf.subarray(offset, offset + 4);
        offset += 4;
      }
      if (buf.length < offset + len) return;
      let payload = buf.subarray(offset, offset + len);
      if (masked) {
        const copy = Buffer.from(payload);
        for (let i = 0; i < copy.length; i++) copy[i] ^= maskKey[i & 3];
        payload = copy;
      }
      this.buffer = buf.subarray(offset + len);
      this._handleFrame(fin, opcode, payload);
      if (this.closed) return;
    }
  }

  _handleFrame(fin, opcode, payload) {
    if (opcode === 0x8) { // close
      if (!this.closed) {
        try { this._sendFrame(0x8, payload.subarray(0, 2)); } catch (_) { /* ignore */ }
        try { this.socket.end(); } catch (_) { /* ignore */ }
        this._finalizeClose();
      }
      return;
    }
    if (opcode === 0x9) { // ping -> pong
      try { this._sendFrame(0xA, payload); } catch (_) { /* ignore */ }
      return;
    }
    if (opcode === 0xA) return; // pong
    if (opcode === 0x1 || opcode === 0x2) {
      if (fin) {
        if (opcode === 0x1) this.emit('message', payload.toString('utf8'));
        else this.emit('binary', payload);
      } else {
        this.fragments = [payload];
        this.fragmentOpcode = opcode;
      }
      return;
    }
    if (opcode === 0x0) {
      if (!this.fragments.length) return;
      this.fragments.push(payload);
      const total = this.fragments.reduce((n, b) => n + b.length, 0);
      if (total > MAX_FRAME) { this.close(1009, 'message too big'); return; }
      if (fin) {
        const full = Buffer.concat(this.fragments);
        const op = this.fragmentOpcode;
        this.fragments = [];
        this.fragmentOpcode = 0;
        if (op === 0x1) this.emit('message', full.toString('utf8'));
        else if (op === 0x2) this.emit('binary', full);
      }
    }
  }

  sendText(str) {
    if (this.closed) return false;
    try { this._sendFrame(0x1, Buffer.from(String(str), 'utf8')); return true; } catch (_) { return false; }
  }

  ping(data = Buffer.alloc(0)) {
    if (this.closed) return;
    try { this._sendFrame(0x9, Buffer.isBuffer(data) ? data : Buffer.from(String(data))); } catch (_) { /* ignore */ }
  }

  _sendFrame(opcode, payload) {
    if (this.closed) return;
    const len = payload.length;
    let header;
    if (len < 126) {
      header = Buffer.alloc(2);
      header[1] = len;
    } else if (len < 65536) {
      header = Buffer.alloc(4);
      header[1] = 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10);
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(len), 2);
    }
    header[0] = 0x80 | opcode;
    this.socket.write(Buffer.concat([header, payload]));
  }

  close(code = 1000, reason = '') {
    if (this.closed) return;
    let payload = Buffer.alloc(0);
    try {
      if (code) {
        const r = Buffer.from(String(reason).slice(0, 120), 'utf8');
        payload = Buffer.alloc(2 + r.length);
        payload.writeUInt16BE(code, 0);
        r.copy(payload, 2);
      }
      this._sendFrame(0x8, payload);
    } catch (_) { /* ignore */ }
    try { this.socket.end(); } catch (_) { /* ignore */ }
    this._finalizeClose();
  }
}
