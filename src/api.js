/* =========================================================
   SHARED API HELPERS
========================================================= */

export const API_URL =
  typeof window !== 'undefined' &&
  window.location.hostname !== 'localhost' &&
  window.location.hostname !== '127.0.0.1'
    ? 'https://ai-interview-bhta.onrender.com'
    : 'http://localhost:5000';

/* =========================================================
   WARMUP

   Free hosting instances stop when nobody uses them, and the first
   request after that takes a long time or fails outright. We wake the
   backend as early as possible and keep it awake while the app is open.
========================================================= */

const WARMUP_URL = `${API_URL}/warmup`;

const WARMUP_TIMEOUT_MS = 20000;

const KEEP_WARM_INTERVAL_MS = 4 * 60 * 1000;

let warmUpPromise = null;

let keepWarmTimer = null;

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function fetchWithTimeout(url, timeoutMs) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error('timeout'));
    }, timeoutMs);

    fetch(url)
      .then(response => {
        clearTimeout(timer);
        resolve(response);
      })
      .catch(error => {
        clearTimeout(timer);
        reject(error);
      });
  });
}

/*
 * Wakes the backend. Retries a few times because a sleeping instance
 * can refuse the first connection while it boots.
 */
export function warmUp(attempts = 4) {
  if (warmUpPromise) {
    return warmUpPromise;
  }

  warmUpPromise = (async () => {
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      try {
        const response = await fetchWithTimeout(WARMUP_URL, WARMUP_TIMEOUT_MS);

        if (response.ok) {
          return true;
        }
      } catch (e) {
        // Still booting; try again below.
      }

      if (attempt < attempts) {
        await delay(1500 * attempt);
      }
    }

    // Allow a later call to try again.
    warmUpPromise = null;

    return false;
  })();

  return warmUpPromise;
}

/*
 * Re-wakes the backend every few minutes so a long session never pays
 * the cold start again.
 */
export function keepWarm(intervalMs = KEEP_WARM_INTERVAL_MS) {
  if (typeof window === 'undefined' || keepWarmTimer) {
    return;
  }

  keepWarmTimer = setInterval(() => {
    warmUpPromise = null;

    warmUp();
  }, intervalMs);
}

/* =========================================================
   STREAMING
========================================================= */

const STREAM_ATTEMPTS = 3;

const COLD_START_STATUSES = [502, 503, 504];

function retryableError(message, status = 0) {
  const error = new Error(message);

  error.status = status;
  error.retryable = true;

  return error;
}

/*
 * Reads a newline-delimited JSON stream from the backend.
 *
 * Every line is either { text } with a new piece of the answer,
 * { error } when the backend failed, or { done: true }.
 *
 * Platforms without a readable response stream (React Native on
 * Android/iOS) fall back to reading the whole body at once, so the
 * text still arrives, just not progressively.
 */
async function runStreamNdjson(url, body, onDelta) {
  let response;

  try {
    response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });
  } catch (e) {
    // No connection at all: usually a sleeping instance.
    throw retryableError('Could not reach the server. Please try again.');
  }

  if (!response.ok) {
    const raw = await response.text().catch(() => '');

    let message = `Server error ${response.status}`;

    try {
      message = JSON.parse(raw)?.error || message;
    } catch (e) {
      // Keep the generic message.
    }

    if (COLD_START_STATUSES.includes(response.status)) {
      throw retryableError(message, response.status);
    }

    throw new Error(message);
  }

  let fullText = '';

  const handleLine = line => {
    const trimmedLine = line.trim();

    if (!trimmedLine) {
      return;
    }

    let event;

    try {
      event = JSON.parse(trimmedLine);
    } catch (e) {
      return;
    }

    if (event?.error) {
      throw new Error(event.error);
    }

    if (typeof event?.text === 'string' && event.text) {
      fullText += event.text;

      onDelta(event.text, fullText);
    }
  };

  const canStream =
    response.body &&
    typeof response.body.getReader === 'function' &&
    typeof window !== 'undefined' &&
    typeof window.TextDecoder === 'function';

  if (!canStream) {
    const raw = await response.text();

    raw.split('\n').forEach(handleLine);

    return fullText;
  }

  const reader = response.body.getReader();

  const decoder = new window.TextDecoder();

  let buffer = '';

  try {
    for (;;) {
      const { done, value } = await reader.read();

      if (done) {
        break;
      }

      buffer += decoder.decode(value, { stream: true });

      let index;

      while ((index = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, index);

        buffer = buffer.slice(index + 1);

        handleLine(line);
      }
    }

    buffer += decoder.decode();

    handleLine(buffer);
  } finally {
    try {
      reader.cancel();
    } catch (e) {
      // Already finished.
    }
  }

  return fullText;
}

/*
 * Streams the answer, retrying when the connection was refused before any
 * text arrived (a waking free-host instance). Once text has arrived a retry
 * would duplicate it, so later errors are passed straight through.
 */
export async function streamNdjson(url, body, onDelta) {
  let started = false;

  const trackedDelta = (delta, fullText) => {
    started = true;

    onDelta(delta, fullText);
  };

  let lastError;

  for (let attempt = 1; attempt <= STREAM_ATTEMPTS; attempt += 1) {
    try {
      return await runStreamNdjson(url, body, trackedDelta);
    } catch (error) {
      lastError = error;

      if (!error?.retryable || started || attempt === STREAM_ATTEMPTS) {
        throw error;
      }

      await delay(1500 * attempt);
    }
  }

  throw lastError;
}
