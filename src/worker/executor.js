import { EventEmitter } from 'node:events';
import { log } from '../shared/logger.js';

/**
 * Executes prompts via the Claude Agent SDK, reusing sessions for follow-ups.
 *
 * A single executor instance manages one logical session. The first call
 * creates the session; subsequent calls resume it with full context.
 *
 * Events:
 *   'chunk'  – partial text (string)
 *   'done'   – { cost, turns, sessionId }
 *   'error'  – error string
 */
export class ClaudeCodeExecutor extends EventEmitter {
  constructor(opts = {}) {
    super();
    this.maxTurns  = opts.maxTurns  ?? Number(process.env.CLAUDE_MAX_TURNS)  ?? 5;
    this.cwd       = opts.cwd       ?? process.env.CLAUDE_WORKING_DIR        ?? process.cwd();
    this._aborted  = false;
    this._query    = null; // lazy-loaded SDK query function
  }

  async start(sessionId, message, opts = {}) {
    this._aborted = false;

    // Lazy-import the SDK so the module still loads if the package is missing
    if (!this._query) {
      try {
        const sdk = await import('@anthropic-ai/claude-agent-sdk');
        this._query = sdk.query;
      } catch {
        this.emit('error', 'Claude Agent SDK not installed. Run: npm i @anthropic-ai/claude-agent-sdk');
        return;
      }
    }

    const queryOpts = {
      allowedTools: ['Read', 'Edit', 'Write', 'Bash', 'Glob', 'Grep', 'Task'],
      maxTurns: opts.maxTurns ?? this.maxTurns,
      permissionMode: 'bypassPermissions',
    };

    // Add additional directories
    const addDirs = process.env.CLAUDE_ADD_DIRS;
    if (addDirs) {
      queryOpts.additionalDirectories = addDirs.split(',').map(d => d.trim()).filter(Boolean);
    }

    // Resume existing session or start fresh
    if (sessionId && opts.resume) {
      queryOpts.resume = sessionId;
    }

    log.info('sdk query', { sessionId, resume: !!opts.resume, message: message.slice(0, 100) });

    let capturedSessionId = sessionId;

    try {
      for await (const msg of this._query({ prompt: message, options: queryOpts })) {
        if (this._aborted) break;

        // Capture session ID from init message
        if (msg.type === 'system' && msg.subtype === 'init' && msg.session_id) {
          capturedSessionId = msg.session_id;
        }

        // Stream assistant text to hub
        if (msg.type === 'assistant' && msg.message?.content) {
          for (const part of msg.message.content) {
            if (part.type === 'text') {
              this.emit('chunk', part.text);
            }
          }
        }

        // Result message at the end
        if (msg.type === 'result' || 'result' in msg) {
          this.emit('done', {
            cost: msg.cost_usd,
            turns: msg.num_turns,
            sessionId: capturedSessionId,
          });
          return;
        }
      }

      // Stream ended without explicit result
      this.emit('done', { sessionId: capturedSessionId });
    } catch (err) {
      this.emit('error', err.message ?? String(err));
    }
  }

  cancel() {
    this._aborted = true;
    log.info('executor cancelled');
  }
}
