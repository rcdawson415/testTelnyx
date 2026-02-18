// ============================================================
// Zero Ops — Voice Agent Demo Server
// ============================================================
// Single Express server that:
//   1. Serves the Vue frontend from /public
//   2. POST /api/call — Initiates outbound call via Telnyx
//   3. POST /api/webhook — Receives Telnyx call events
//      (answer → start AI assistant → conversation end → hangup)
//
// Local dev:  npm run dev  →  http://localhost:3001
// Production: Wrapped with serverless-http for AWS Lambda
//
// Uses Telnyx Node SDK v4 (telnyx@4.x)
// ============================================================

require('dotenv').config();
const path = require('path');
const express = require('express');
const cors = require('cors');

const app = express();

// ---- Config ----
const TELNYX_API_KEY = process.env.TELNYX_API_KEY;
const TELNYX_CONNECTION_ID = process.env.TELNYX_CONNECTION_ID;
const TELNYX_FROM_NUMBER = process.env.TELNYX_FROM_NUMBER;
const WEBHOOK_URL = process.env.WEBHOOK_URL;

// Initialize Telnyx SDK v4
// The v4 package exports a class as default
let client;
try {
  const Telnyx = require('telnyx').default || require('telnyx');
  client = new Telnyx({ apiKey: TELNYX_API_KEY });
} catch (err) {
  console.warn('[Init] Telnyx SDK not loaded:', err.message);
  console.warn('[Init] API calls will fail — install with: npm install telnyx');
}

// ---- Middleware ----
app.use(cors());
app.use(express.json());

// Serve Vue frontend from /public
app.use(express.static(path.join(__dirname, 'public')));

// In-memory call tracking (use DynamoDB in production Lambda)
const activeCalls = new Map();

// ============================================================
// POST /api/call
// ============================================================
app.post('/api/call', async (req, res) => {
  try {
    const { to } = req.body;

    if (!to || typeof to !== 'string') {
      return res.status(400).json({ error: 'Missing "to" phone number' });
    }

    // Validate E.164 format
    if (!/^\+[1-9]\d{6,14}$/.test(to)) {
      return res.status(400).json({
        error: 'Invalid phone number. Use E.164 format: +15551234567'
      });
    }

    console.log(`[Call] Initiating outbound call to ${to}`);

    // Telnyx v4: client.calls.dial()
    const response = await client.calls.dial({
      connection_id: TELNYX_CONNECTION_ID,
      to,
      from: TELNYX_FROM_NUMBER,
      webhook_url: WEBHOOK_URL,
      webhook_url_method: 'POST',
    });

    const callControlId = response.data.call_control_id;
    const callLegId = response.data.call_leg_id;

    activeCalls.set(callControlId, {
      to,
      status: 'initiated',
      createdAt: new Date().toISOString(),
    });

    console.log(`[Call] Call created: ${callControlId}`);

    return res.json({
      success: true,
      call_control_id: callControlId,
      call_leg_id: callLegId,
      message: 'Call initiated. Voice agent will connect when answered.',
    });

  } catch (err) {
    console.error('[Call] Error:', err.message || err);
    return res.status(500).json({
      error: err.message || 'Failed to initiate call',
    });
  }
});

// ============================================================
// POST /api/webhook
// Flow: answer → speak greeting → start transcription → user
//       speaks → get reply → speak reply → hangup
// ============================================================
app.post('/api/webhook', async (req, res) => {
  // Always respond 200 quickly so Telnyx doesn't retry
  res.status(200).send('OK');

  try {
    const event = req.body.data;
    if (!event) return;

    const eventType = event.event_type;
    const callControlId = event.payload?.call_control_id;

    console.log(`[Webhook] ${eventType} | ${callControlId?.slice(0, 20)}...`);

    switch (eventType) {

      case 'call.initiated': {
        if (activeCalls.has(callControlId)) {
          activeCalls.get(callControlId).status = 'ringing';
        }
        break;
      }

      // Step 1: Callee answered → speak the greeting
      case 'call.answered': {
        console.log('[Webhook] Call answered — speaking greeting...');

        if (activeCalls.has(callControlId)) {
          activeCalls.get(callControlId).status = 'greeting';
        }

        const greeting = 'Hi there! This is the Zero Ops AI assistant. Thanks for taking this demo call. How can I help you today?';

        try {
          await client.calls.actions.speak(callControlId, {
            payload: greeting,
            voice: 'Telnyx.NaturalHD.Estelle',
            language: 'en-US',
          });
        } catch (err) {
          console.error('[Webhook] Greeting speak error:', err.message || err);
        }
        break;
      }

      // Step 2: Greeting finished → start listening for user speech
      case 'call.speak.ended': {
        const call = activeCalls.get(callControlId);
        if (!call) break;

        if (call.status === 'greeting') {
          // Greeting just finished — start transcription to listen
          console.log('[Webhook] Greeting done — now listening for user...');
          call.status = 'listening';

          try {
            await client.calls.actions.startTranscription(callControlId, {
              transcription_engine: 'Deepgram',
            });
          } catch (err) {
            console.error('[Webhook] Start transcription error:', err.message || err);
          }

        } else if (call.status === 'replying') {
          // Reply finished — hang up
          console.log('[Webhook] Reply done — hanging up');
          call.status = 'completed';

          try {
            await client.calls.actions.hangup(callControlId);
          } catch (e) {
            if (!e.message?.includes('90018')) {
              console.error('[Webhook] Hangup error:', e.message);
            }
          }
        }
        break;
      }

      case 'call.speak.started': {
        console.log('[Webhook] Speaking...');
        break;
      }

      // Step 3: User speech transcribed → generate reply and speak it
      case 'call.transcription': {
        const call = activeCalls.get(callControlId);

        // Log full payload to debug structure
        console.log('[Webhook] Transcription payload:', JSON.stringify(event.payload, null, 2));

        // Support both payload shapes: transcription_data.transcript or direct transcript
        const transcript =
          event.payload?.transcription_data?.transcript ||
          event.payload?.transcript ||
          '';

        console.log(`[Webhook] User said: "${transcript}"`);

        // Only act while we're listening
        if (!call || call.status !== 'listening') break;

        // Ignore empty/silence transcriptions
        if (!transcript.trim()) break;

        console.log('[Webhook] Got user input — stopping transcription & generating reply...');
        call.status = 'replying';

        // Stop transcription so we don't get more events while replying
        try {
          await client.calls.actions.stopTranscription(callControlId);
        } catch (e) {
          console.error('[Webhook] Stop transcription error:', e.message);
        }

        // Generate a reply (from /api/reply endpoint logic)
        const reply = `Thanks for saying: "${transcript}". That's really interesting! Unfortunately this is just a demo, so I'll let you go. Have a great day!`;

        try {
          await client.calls.actions.speak(callControlId, {
            payload: reply,
            voice: 'Telnyx.NaturalHD.Estelle',
            language: 'en-US',
          });
        } catch (err) {
          console.error('[Webhook] Reply speak error:', err.message || err);
          // If speak fails, hang up
          try { await client.calls.actions.hangup(callControlId); } catch (e) {}
        }
        break;
      }

      case 'call.hangup': {
        console.log('[Webhook] Call ended');
        activeCalls.delete(callControlId);
        break;
      }

      // Answering machine → hang up
      case 'call.machine.detection.ended': {
        const result = event.payload?.result;
        console.log(`[Webhook] AMD: ${result}`);
        if (result === 'machine') {
          try { await client.calls.actions.hangup(callControlId); } catch (e) {}
        }
        break;
      }

      default:
        console.log(`[Webhook] Unhandled: ${eventType}`);
    }

  } catch (err) {
    console.error('[Webhook] Error:', err.message || err);
  }
});

// ============================================================
// POST /api/greeting — returns a greeting message
// ============================================================
app.post('/api/greeting', async (req, res) => {
  const greeting = 'Hi there! This is the Zero Ops AI assistant. Thanks for taking this demo call. How can I help you today?';
  return res.json({ greeting });
});

// ============================================================
// POST /api/reply — generates a reply based on user transcript
// ============================================================
app.post('/api/reply', async (req, res) => {
  const { transcript } = req.body;
  console.log(`[Reply] User said: "${transcript}"`);
  const reply = `Thanks for saying: "${transcript}". That's really interesting! Unfortunately this is just a demo, so I'll let you go. Have a great day!`;
  return res.json({ reply });
});

// ============================================================
// GET /api/health
// ============================================================
app.get('/api/health', (req, res) => {
  res.json({
    status: 'ok',
    service: 'zero-ops-voice-demo',
    timestamp: new Date().toISOString(),
    activeCalls: activeCalls.size,
  });
});

// ============================================================
// GET /api/status/:id
// ============================================================
app.get('/api/status/:id', (req, res) => {
  const call = activeCalls.get(req.params.id);
  if (!call) return res.status(404).json({ error: 'Call not found' });
  return res.json(call);
});

// ============================================================
// Catch-all: serve Vue app for any non-API route
// ============================================================
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// ============================================================
// Start server (local) or export for Lambda (production)
// ============================================================
if (process.env.AWS_LAMBDA_FUNCTION_NAME) {
  const serverless = require('serverless-http');
  module.exports.handler = serverless(app);
} else {
  const PORT = process.env.PORT || 3001;
  app.listen(PORT, () => {
    console.log(`\n⚡ Zero Ops Voice Demo running on http://localhost:${PORT}\n`);
  });
}