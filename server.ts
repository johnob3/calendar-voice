import express from "express";
import path from "path";
import fs from "fs";
import { fileURLToPath } from "url";
import { google } from "googleapis";
import session from "express-session";
import cookieParser from "cookie-parser";
import dotenv from "dotenv";

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = 3000;

// 1. CRITICAL: Top-level API routes without middleware dependencies
app.get("/api/health-check", (req, res) => {
  res.json({ status: "ok" });
});

app.get("/api/config", (req, res) => {
  res.json({
    hasApiKey: !!process.env.GEMINI_API_KEY,
    apiKey: process.env.GEMINI_API_KEY || ""
  });
});

// 2. Global Logging
app.use((req, res, next) => {
  if (req.url.startsWith("/api")) {
    console.log(`[API CALL] ${req.method} ${req.url}`);
  }
  next();
});

app.set("trust proxy", 1);

app.use(express.json({ limit: "20mb" }));
app.use(express.urlencoded({ limit: "20mb", extended: true }));
app.use(cookieParser());
app.use(
  session({
    secret: process.env.SESSION_SECRET || "voice-calendar-secret",
    resave: true,
    saveUninitialized: true,
    name: "voice_calendar_session",
    proxy: true,
    cookie: {
      secure: true,
      sameSite: "none",
      httpOnly: true,
      maxAge: 7 * 24 * 60 * 60 * 1000, // 7 days
    },
  })
);

// Dynamic OAuth2 client helper
const getOAuth2Client = (req: express.Request) => {
  // Use the PLATFORM provided APP_URL if available, which is most reliable
  // Fallback to dynamic detection for local development
  let baseUrl = process.env.APP_URL;
  
  if (!baseUrl) {
    const protocol = req.headers["x-forwarded-proto"] || "https";
    const host = req.headers["x-forwarded-host"] || req.headers["host"];
    baseUrl = `${protocol}://${host}`;
  }
  
  // Ensure no trailing slash on baseUrl
  if (baseUrl.endsWith('/')) baseUrl = baseUrl.slice(0, -1);
  
  const redirectUri = `${baseUrl}/auth/callback`;
  
  console.log(`[AUTH] Client ID: ${process.env.GOOGLE_CLIENT_ID ? 'Set' : 'MISSING'}`);
  console.log(`[AUTH] Redirect URI: ${redirectUri}`);
  
  return new google.auth.OAuth2(
    process.env.GOOGLE_CLIENT_ID,
    process.env.GOOGLE_CLIENT_SECRET,
    redirectUri
  );
};

// API Routes
app.get("/api/auth/url", (req, res) => {
  const client = getOAuth2Client(req);
  const scopes = [
    "https://www.googleapis.com/auth/calendar.events",
    "https://www.googleapis.com/auth/calendar.readonly",
  ];

  const url = client.generateAuthUrl({
    access_type: "offline",
    scope: scopes,
    prompt: "consent",
  });

  res.json({ url });
});

app.get(["/auth/callback", "/auth/callback/"], async (req, res) => {
  const { code } = req.query;
  const client = getOAuth2Client(req);
  try {
    const { tokens } = await client.getToken(code as string);
    // Store in session as primary
    (req.session as any).tokens = tokens;

    req.session.save((err) => {
      if (err) console.error("Session save error:", err);
      
      // Also send tokens to client as fallback
      res.send(`
        <html>
          <body>
            <script>
              if (window.opener) {
                window.opener.postMessage({ 
                  type: 'OAUTH_AUTH_SUCCESS',
                  tokens: ${JSON.stringify(tokens)}
                }, '*');
                window.close();
              } else {
                // Fallback for mobile: pass tokens in URL
                window.location.href = '/?tokens=' + encodeURIComponent(JSON.stringify(${JSON.stringify(tokens)}));
              }
            </script>
            <p>Authentication successful. This window should close automatically.</p>
          </body>
        </html>
      `);
    });
  } catch (error) {
    console.error("Error exchanging code for tokens:", error);
    res.status(500).send("Authentication failed");
  }
});

app.get("/api/auth/status", (req, res) => {
  const tokens = getTokens(req);
  res.json({ 
    isAuthenticated: !!tokens,
    hasApiKey: !!process.env.GEMINI_API_KEY
  });
});

app.get("/api/auth/logout", (req, res) => {
  req.session.destroy(() => {
    res.json({ success: true });
  });
});

const getTokens = (req: express.Request) => {
  try {
    // 1. Check session safely
    let tokens = req.session ? (req.session as any).tokens : null;
    
    // 2. Check body (for POST requests)
    if (!tokens && req.body && req.body.tokens) {
      tokens = req.body.tokens;
    }

    // 3. Check query (for GET requests)
    if (!tokens && req.query && req.query.tokens) {
      try {
        tokens = JSON.parse(req.query.tokens as string);
      } catch (e) {
        console.error("Failed to parse tokens from query string");
      }
    }

    // 4. Fallback to header
    const headerTokens = req.headers["x-google-tokens"];
    if (!tokens && headerTokens) {
      try {
        tokens = JSON.parse(headerTokens as string);
      } catch (e) {
        console.error("Failed to parse tokens from header:", e);
      }
    }

    return tokens;
  } catch (err) {
    // Avoid console.error in production to prevent crashes if something is weirdly null
    return null;
  }
};

app.post("/api/calendar/events", async (req, res) => {
  const tokens = getTokens(req);
  if (!tokens) {
    console.error("No tokens found for POST /api/calendar/events");
    return res.status(401).json({ error: "Not authenticated" });
  }

  const client = getOAuth2Client(req);
  client.setCredentials(tokens);
  const calendar = google.calendar({ version: "v3", auth: client });

  try {
    const { event } = req.body;
    const response = await calendar.events.insert({
      calendarId: "primary",
      requestBody: event,
    });
    res.json(response.data);
  } catch (error: any) {
    console.error("Error creating event:", error);
    res.status(500).json({ error: error.message });
  }
});

app.get("/api/calendar/events", async (req, res) => {
  const tokens = getTokens(req);
  if (!tokens) {
    console.error("No tokens found for GET /api/calendar/events");
    return res.status(401).json({ error: "Not authenticated" });
  }

  const client = getOAuth2Client(req);
  client.setCredentials(tokens);
  const calendar = google.calendar({ version: "v3", auth: client });

  try {
    const timeMin = (req.query.timeMin as string) || new Date().toISOString();
    const timeMax = req.query.timeMax as string | undefined;
    
    const response = await calendar.events.list({
      calendarId: "primary",
      timeMin: timeMin,
      timeMax: timeMax,
      maxResults: 100, // Increased to ensure all-day events are covered
      singleEvents: true,
      orderBy: "startTime",
    });
    res.json(response.data.items);
  } catch (error: any) {
    console.error("Error listing events:", error);
    res.status(500).json({ error: error.message });
  }
});

// Global error handler for future-proofing
app.use((err: any, req: express.Request, res: express.Response, next: express.NextFunction) => {
  console.error("[CRITICAL ERROR]", err);
  // Prevent returning 400/500 without a body
  res.status(err.status || 500).json({
    error: "Internal Server Error",
    message: err.message,
    code: err.code || "UNKNOWN_ERROR",
    suggestion: "Proverite environment varijable i osvežite stranicu."
  });
});

async function startServer() {
  // Ultra-robust environment detection
  // 1. Check if explicitly set to production
  // 2. Check if running in a Cloud Run environment (Shared Link) - APP_URL is usually present
  const distPath = path.join(__dirname, "dist");
  const hasDist = fs.existsSync(path.join(distPath, "index.html"));
  
  // Robust production detection: 
  // 1. Explicitly set
  // 2. Or is the "pre" (Shared) environment
  const isSharedLink = !!process.env.APP_URL && process.env.APP_URL.includes("-pre-");
  const isProd = process.env.NODE_ENV === "production" || (isSharedLink && hasDist);
  
  console.log(`[SERVER] Mode: ${isProd ? "PRODUCTION" : "DEVELOPMENT"}`);
  console.log(`[SERVER] Dist Found: ${hasDist}`);
  
  // Hardcoded Port Handling - Must strictly use 3000
  const port = 3000;

  if (!isProd) {
    try {
      const { createServer: createViteServer } = await import("vite");
      const vite = await createViteServer({
        server: { middlewareMode: true },
        appType: "spa",
      });
      app.use(vite.middlewares);
      console.log("[DEV] Vite middleware loaded");
    } catch (e) {
      console.error("[DEV] Failed to load Vite middleware:", e);
    }
  } else {
    // Basic root-relative path resolution
    const distPath = path.join(process.cwd(), "dist");
    
    console.log(`[PROD] Looking for dist at: ${distPath}`);
    
    if (fs.existsSync(distPath)) {
      app.use(express.static(distPath));
      
      // Critical Catch-all MUST be last
      app.get("*", (req, res) => {
        // Special case for API to avoid infinite loops if route missing
        if (req.url.startsWith("/api/")) {
          return res.status(404).json({ error: "API Route not found" });
        }
        res.sendFile(path.join(distPath, "index.html"));
      });
    } else {
      app.get("*", (req, res) => {
        res.status(503).send("Aplikacija se inicijalizuje... Osvežite za 10 sekundi.");
      });
    }
  }

  app.listen(port, "0.0.0.0", () => {
    console.log(`Server running on http://0.0.0.0:${port}`);
  });
}

startServer();
