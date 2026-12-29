export const config = {
  runtime: "edge",
};

export default async function handler(request) {
  const origin = (request.headers.get("Origin") || "").replace(/\/+$/, "");
  const allowedRaw = (process.env.ALLOWED_ORIGIN || "*").trim();
  const allowedList =
    allowedRaw === "*"
      ? []
      : allowedRaw
          .split(",")
          .map((s) => s.trim().replace(/\/+$/, ""))
          .filter(Boolean);

  const corsOrigin =
    allowedRaw === "*"
      ? "*"
      : allowedList.includes(origin)
      ? origin
      : allowedList[0] || "*";

  const corsHeaders = {
    "Access-Control-Allow-Origin": corsOrigin,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, x-app-passcode",
    "Access-Control-Expose-Headers": "X-Provider",
    "Vary": "Origin",
  };

  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders });
  }

  // Health check: browser mein /api/chat kholkar verify karne ke liye
  if (request.method === "GET") {
    return new Response(
      JSON.stringify(
        {
          status: "ok",
          service: "Nemotron 3 Ultra Vercel Proxy",
          nvidia_key_set: Boolean(process.env.NVIDIA_API_KEY),
          openrouter_backup_set: Boolean(process.env.OPENROUTER_API_KEY),
          passcode_enabled: Boolean(process.env.APP_PASSCODE),
          allowed_origin: allowedRaw,
          model: process.env.MODEL_ID || "nvidia/nemotron-3-ultra-550b-a55b",
        },
        null,
        2
      ),
      {
        status: 200,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      }
    );
  }

  if (request.method !== "POST") {
    return new Response(JSON.stringify({ error: "Method not allowed" }), {
      status: 405,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }

  if (allowedRaw !== "*" && origin && !allowedList.includes(origin)) {
    return new Response(
      JSON.stringify({ error: "Origin not allowed: " + origin }),
      {
        status: 403,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      }
    );
  }

  if (process.env.APP_PASSCODE) {
    const given = request.headers.get("x-app-passcode") || "";
    if (given !== process.env.APP_PASSCODE) {
      return new Response(
        JSON.stringify({ error: "Passcode galat hai ya missing hai." }),
        {
          status: 401,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        }
      );
    }
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return new Response(JSON.stringify({ error: "Invalid JSON body" }), {
      status: 400,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }

  const cleanMessages = Array.isArray(body.messages)
    ? body.messages
        .filter(
          (m) =>
            m &&
            ["system", "user", "assistant"].includes(m.role) &&
            typeof m.content === "string" &&
            m.content.trim().length > 0
        )
        .map((m) => ({ role: m.role, content: m.content }))
    : [];

  if (cleanMessages.length === 0) {
    return new Response(
      JSON.stringify({ error: "Valid messages array required." }),
      {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      }
    );
  }

  const stream = body.stream !== false;
  const enableThinking = Boolean(body.enable_thinking);
  const temperature = Number.isFinite(body.temperature)
    ? Math.min(Math.max(body.temperature, 0), 1.5)
    : 0.6;
  const maxTokens = Number.isFinite(body.max_tokens)
    ? Math.min(Math.max(Math.floor(body.max_tokens), 128), 16384)
    : 4096;

  const nvidiaModel = process.env.MODEL_ID || "nvidia/nemotron-3-ultra-550b-a55b";
  const openRouterModel =
    process.env.OPENROUTER_MODEL_ID || "nvidia/nemotron-3-ultra-550b-a55b:free";

  async function callNvidia() {
    return fetch("https://integrate.api.nvidia.com/v1/chat/completions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${process.env.NVIDIA_API_KEY}`,
        "Content-Type": "application/json",
        Accept: stream ? "text/event-stream" : "application/json",
      },
      body: JSON.stringify({
        model: nvidiaModel,
        messages: cleanMessages,
        temperature,
        max_tokens: maxTokens,
        stream,
        chat_template_kwargs: {
          enable_thinking: enableThinking,
        },
      }),
    });
  }

  async function callOpenRouter() {
    return fetch("https://openrouter.ai/api/v1/chat/completions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${process.env.OPENROUTER_API_KEY}`,
        "Content-Type": "application/json",
        "HTTP-Referer": origin || "https://vercel.app",
        "X-Title": "Nemotron 3 Ultra Web App",
      },
      body: JSON.stringify({
        model: openRouterModel,
        messages: cleanMessages,
        temperature,
        max_tokens: maxTokens,
        stream,
      }),
    });
  }

  let upstream = null;
  let providerUsed = "nvidia";

  if (process.env.NVIDIA_API_KEY) {
    try {
      upstream = await callNvidia();
    } catch {
      upstream = null;
    }
  }

  if (
    (!upstream || upstream.status === 429 || upstream.status >= 500) &&
    process.env.OPENROUTER_API_KEY
  ) {
    try {
      const backup = await callOpenRouter();
      if (backup.ok || !upstream) {
        upstream = backup;
        providerUsed = "openrouter";
      }
    } catch {
      // Original NVIDIA response/error rehne dein
    }
  }

  if (!upstream) {
    return new Response(
      JSON.stringify({
        error: "API key set nahi hai ya upstream unreachable hai. Env vars check karein.",
      }),
      { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } }
    );
  }

  if (!upstream.ok) {
    const errText = await upstream.text();
    return new Response(
      JSON.stringify({
        error: `Provider (${providerUsed}) error ${upstream.status}`,
        details: errText.slice(0, 600),
      }),
      { status: upstream.status, headers: { ...corsHeaders, "Content-Type": "application/json" } }
    );
  }

  if (stream) {
    return new Response(upstream.body, {
      status: 200,
      headers: {
        ...corsHeaders,
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        "X-Provider": providerUsed,
      },
    });
  }

  const text = await upstream.text();
  return new Response(text, {
    status: 200,
    headers: {
      ...corsHeaders,
      "Content-Type": "application/json",
      "X-Provider": providerUsed,
    },
  });
}
