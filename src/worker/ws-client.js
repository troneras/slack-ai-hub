import WebSocket from 'ws';
import { parse, serialize, registerMsg, pongMsg } from '../shared/protocol.js';
import { log } from '../shared/logger.js';

/**
 * WebSocket client that connects to the hub.
 * Handles auto-reconnect with exponential backoff.
 */
export class WsClient {
  constructor(url, { name, backend, capabilities, onExecute, onCancel }) {
    this._url  = url;
    this._name = name;
    this._backend = backend;
    this._capabilities = capabilities;
    this._onExecute = onExecute;
    this._onCancel  = onCancel;

    this._ws = null;
    this._workerId = null;
    this._activeJobs = 0;
    this._retryDelay = 1000;
    this._maxRetry   = 30_000;
  }

  connect() {
    log.info('connecting to hub', { url: this._url });
    this._ws = new WebSocket(this._url);

    this._ws.on('open', () => {
      this._retryDelay = 1000;
      log.info('connected to hub');
      this._ws.send(serialize(registerMsg(this._name, this._backend, this._capabilities)));
    });

    this._ws.on('message', (raw) => {
      const msg = parse(raw);
      if (!msg) return;

      switch (msg.type) {
        case 'registered':
          this._workerId = msg.workerId;
          log.info('registered with hub', { workerId: msg.workerId });
          break;

        case 'ping':
          this._ws.send(serialize(pongMsg(this._activeJobs)));
          break;

        case 'execute':
          this._activeJobs++;
          this._onExecute(msg, {
            sendChunk: (text) => this.send({ type: 'chunk', requestId: msg.requestId, text }),
            sendDone:  (result) => {
              this._activeJobs = Math.max(0, this._activeJobs - 1);
              this.send({ type: 'done', requestId: msg.requestId, result });
            },
            sendError: (error) => {
              this._activeJobs = Math.max(0, this._activeJobs - 1);
              this.send({ type: 'error', requestId: msg.requestId, error });
            },
          });
          break;

        case 'cancel':
          this._onCancel(msg.requestId);
          break;

        default:
          log.debug('unknown message type', { type: msg.type });
      }
    });

    this._ws.on('close', () => {
      log.warn('disconnected from hub, retrying', { delay: this._retryDelay });
      setTimeout(() => this.connect(), this._retryDelay);
      this._retryDelay = Math.min(this._retryDelay * 2, this._maxRetry);
    });

    this._ws.on('error', (err) => {
      log.error('ws error', { error: err.message });
    });
  }

  send(msg) {
    if (this._ws?.readyState === WebSocket.OPEN) {
      this._ws.send(serialize(msg));
    }
  }
}
