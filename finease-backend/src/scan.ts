import { Router, Request, Response } from "express"
import axios from "axios"

const router = Router()

export type ScannedReceipt = {
  transaction?: string
  amount?: number
  date?: string
  category?: string
  method?: string
  type?: "Debit" | "Credit"
  confidence: "high" | "medium" | "low"
  raw?: string
}

export type ScannedReceiptMulti = {
  transactions: ScannedReceipt[]
  confidence: "high" | "medium" | "low"
  raw?: string
}

const SINGLE_PROMPT = `You are a receipt data extractor for an Indian finance app.
Analyze this receipt/bill image and extract transaction details.
Respond ONLY with a valid JSON object — no markdown, no explanation, no backticks.

JSON format:
{
  "transaction": "merchant name or transaction description",
  "amount": 5000,
  "date": "2026-04-20",
  "category": "Food",
  "method": "UPI",
  "type": "Debit",
  "confidence": "high"
}

Rules:
- amount must be a plain number like 499 — no ₹ symbol
- date must be yyyy-MM-dd format or null
- category must be one of: Income, Subscription, Food, Shopping, Utilities, Transport, Health, Entertainment, Other
- method must be one of: UPI, Credit Card, Debit Card, Net Banking, Cash, Bank Transfer, or null
- type must be exactly "Debit" or "Credit"
- NEVER return markdown or backticks — raw JSON only`

const MULTI_PROMPT = `You are a transaction extractor for an Indian finance app.
This image may be a bank statement, UPI app screenshot, or list of transactions.
Extract ALL transactions visible in the image.
Respond ONLY with a valid JSON array — no markdown, no explanation, no backticks.

JSON format:
[
  {
    "transaction": "merchant or description",
    "amount": 500,
    "date": "2026-04-20",
    "category": "Food",
    "method": "UPI",
    "type": "Debit",
    "confidence": "high"
  }
]

Rules:
- amount is always a plain positive number — no ₹ symbol
- date must be yyyy-MM-dd; if unclear use today's date
- category: Income | Subscription | Food | Shopping | Utilities | Transport | Health | Entertainment | Other
- method: UPI | Credit Card | Debit Card | Net Banking | Cash | Bank Transfer — or null if unclear
- type: "Debit" for money going out, "Credit" for money coming in
- If only 1 transaction visible, still return a JSON array with 1 item
- NEVER return markdown or backticks — raw JSON array only`

async function callGroqVision(base64: string, prompt: string, mimeType = "image/jpeg"): Promise<string> {
  const apiKey = process.env.GROQ_API_KEY
  if (!apiKey || apiKey.startsWith("eyJ")) {
    throw {
      status: 401,
      code: "AUTH_ERROR",
      message: "Server GROQ_API_KEY is not configured or invalid in backend .env",
    }
  }

  const model = process.env.GROQ_VISION_MODEL || "meta-llama/llama-4-scout-17b-16e-instruct"

  try {
    const response = await axios.post(
      "https://api.groq.com/openai/v1/chat/completions",
      {
        model: model,
        max_tokens: 1024,
        temperature: 0.1,
        messages: [
          {
            role: "user",
            content: [
              {
                type: "image_url",
                image_url: { url: `data:${mimeType};base64,${base64}` },
              },
              { type: "text", text: prompt },
            ],
          },
        ],
      },
      {
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        timeout: 30000,
      }
    )

    return response.data?.choices?.[0]?.message?.content?.trim() ?? ""
  } catch (err: any) {
    const status = err?.response?.status ?? 500
    const errData = err?.response?.data?.error

    console.error(`[Scan Backend] Groq call failed (${status}):`, errData?.message || err.message)

    // Check if OpenRouter fallback is configured
    const openRouterKey = process.env.OPENROUTER_API_KEY
    if (openRouterKey && (status === 401 || status === 404)) {
      console.log("[Scan Backend] Attempting OpenRouter vision fallback...")
      try {
        const fallbackRes = await axios.post(
          "https://openrouter.ai/api/v1/chat/completions",
          {
            model: "meta-llama/llama-3.2-11b-vision-instruct:free",
            messages: [
              {
                role: "user",
                content: [
                  {
                    type: "image_url",
                    image_url: { url: `data:${mimeType};base64,${base64}` },
                  },
                  { type: "text", text: prompt },
                ],
              },
            ],
          },
          {
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${openRouterKey}`,
            },
            timeout: 30000,
          }
        )
        return fallbackRes.data?.choices?.[0]?.message?.content?.trim() ?? ""
      } catch (fallbackErr: any) {
        console.error("[Scan Backend] OpenRouter fallback also failed:", fallbackErr.message)
      }
    }

    if (status === 401) {
      throw {
        status: 401,
        code: "AUTH_ERROR",
        message: "Invalid or revoked GROQ_API_KEY on server. Please update GROQ_API_KEY in server environment.",
      }
    }

    throw {
      status,
      code: "AI_SERVICE_ERROR",
      message: errData?.message || `AI vision service error (${status})`,
    }
  }
}

// ── POST /scan/receipt (or /api/scan-receipt) ──────────────────────────────────
router.post("/receipt", async (req: Request, res: Response) => {
  const { imageBase64, mimeType = "image/jpeg" } = req.body

  if (!imageBase64) {
    return res.status(400).json({ error: "imageBase64 is required", code: "BAD_REQUEST" })
  }

  try {
    const text = await callGroqVision(imageBase64, SINGLE_PROMPT, mimeType)
    const clean = text.replace(/```json|```/g, "").trim()

    let parsed: ScannedReceipt
    try {
      parsed = JSON.parse(clean) as ScannedReceipt
    } catch {
      parsed = { confidence: "low", raw: text }
    }

    return res.status(200).json(parsed)
  } catch (err: any) {
    const status = err.status || 500
    return res.status(status).json({
      error: err.message || "Failed to scan receipt",
      code: err.code || "SCAN_FAILED",
    })
  }
})

// ── POST /scan/multi (or /api/import-media) ───────────────────────────────────
router.post("/multi", async (req: Request, res: Response) => {
  const { imageBase64, mimeType = "image/jpeg" } = req.body

  if (!imageBase64) {
    return res.status(400).json({ error: "imageBase64 is required", code: "BAD_REQUEST" })
  }

  try {
    const text = await callGroqVision(imageBase64, MULTI_PROMPT, mimeType)
    const clean = text.replace(/```json|```/g, "").trim()

    let transactions: ScannedReceipt[] = []
    let overallConf: "high" | "medium" | "low" = "medium"

    try {
      const parsed = JSON.parse(clean)
      transactions = Array.isArray(parsed) ? parsed : [parsed]
      overallConf = transactions.every((t) => t.confidence === "high")
        ? "high"
        : transactions.some((t) => t.confidence === "low")
        ? "low"
        : "medium"
    } catch {
      return res.status(200).json({
        transactions: [],
        confidence: "low",
        raw: text,
      })
    }

    return res.status(200).json({
      transactions,
      confidence: overallConf,
    })
  } catch (err: any) {
    const status = err.status || 500
    return res.status(status).json({
      error: err.message || "Failed to parse transactions",
      code: err.code || "SCAN_FAILED",
      transactions: [],
      confidence: "low",
    })
  }
})

export default router
