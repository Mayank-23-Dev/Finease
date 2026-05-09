// src/lib/scan-receipt.ts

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

const BACKEND_URL = (import.meta.env.VITE_BACKEND_URL || "").replace(/\/+$/, "")

function getApiEndpoint(path: string): string {
  // If VITE_BACKEND_URL is provided, use absolute URL; otherwise use relative path (works with Vite proxy or same-domain deployment)
  if (BACKEND_URL) {
    return `${BACKEND_URL}${path}`
  }
  return path
}

// ── Client-side Image compression ─────────────────────────────────────────────
function compressImage(file: File, maxPx = 1024): Promise<{ base64: string; mimeType: string }> {
  return new Promise((resolve, reject) => {
    const img = new Image()
    const url = URL.createObjectURL(file)

    img.onload = () => {
      URL.revokeObjectURL(url)

      let { width, height } = img
      if (width > maxPx || height > maxPx) {
        if (width > height) {
          height = Math.round((height * maxPx) / width)
          width = maxPx
        } else {
          width = Math.round((width * maxPx) / height)
          height = maxPx
        }
      }

      const canvas = document.createElement("canvas")
      canvas.width = width
      canvas.height = height
      const ctx = canvas.getContext("2d")
      if (!ctx) return reject(new Error("Canvas not supported"))
      ctx.drawImage(img, 0, 0, width, height)

      const mimeType = "image/jpeg"
      const dataUrl = canvas.toDataURL(mimeType, 0.82)
      const base64 = dataUrl.split(",")[1]
      console.log("[scan-receipt] Compressed for backend upload:", Math.round((base64.length * 0.75) / 1024), "KB")
      resolve({ base64, mimeType })
    }

    img.onerror = () => {
      URL.revokeObjectURL(url)
      reject(new Error("Failed to load image file"))
    }
    img.src = url
  })
}

// ── Single receipt scan via Backend ───────────────────────────────────────────
export async function scanReceipt(imageFile: File): Promise<ScannedReceipt> {
  console.log("[scan-receipt] Requesting backend receipt scan for:", imageFile.name)
  const { base64, mimeType } = await compressImage(imageFile, 1024)

  const endpoint = getApiEndpoint("/scan/receipt")

  let response: Response
  try {
    response = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        imageBase64: base64,
        mimeType: mimeType,
      }),
    })
  } catch (netErr: any) {
    console.error("[scan-receipt] Network error connecting to backend:", netErr)
    throw new Error("AI scan unavailable (server connection failed), please fill manually")
  }

  if (!response.ok) {
    let errBody: any = null
    try {
      errBody = await response.json()
    } catch {
      // Ignored
    }

    if (response.status === 401 || errBody?.code === "AUTH_ERROR") {
      console.error("[scan-receipt] Server AI Auth failure:", errBody?.error || "401 Unauthorized")
      throw new Error("AI scan unavailable (server API key invalid), please fill manually")
    }

    const message = errBody?.error || `AI scan failed (${response.status})`
    console.error("[scan-receipt] Server returned error:", message)
    throw new Error("AI scan unavailable, please fill manually")
  }

  const result: ScannedReceipt = await response.json()
  console.log("[scan-receipt] Backend parsed receipt:", result)
  return result
}

// ── Multi-transaction screenshot scan via Backend ─────────────────────────────
export async function scanReceiptMulti(imageFile: File): Promise<ScannedReceiptMulti> {
  console.log("[scan-receipt] Requesting backend multi-scan for:", imageFile.name)
  const { base64, mimeType } = await compressImage(imageFile, 1280)

  const endpoint = getApiEndpoint("/scan/multi")

  let response: Response
  try {
    response = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        imageBase64: base64,
        mimeType: mimeType,
      }),
    })
  } catch (netErr: any) {
    console.error("[scan-receipt] Network error connecting to backend:", netErr)
    throw new Error("AI scan unavailable (server connection failed), please fill manually")
  }

  if (!response.ok) {
    let errBody: any = null
    try {
      errBody = await response.json()
    } catch {
      // Ignored
    }

    if (response.status === 401 || errBody?.code === "AUTH_ERROR") {
      console.error("[scan-receipt] Server AI Auth failure:", errBody?.error || "401 Unauthorized")
      throw new Error("AI scan unavailable (server API key invalid), please fill manually")
    }

    console.error("[scan-receipt] Server returned error:", errBody?.error || response.status)
    throw new Error("AI scan unavailable, please fill manually")
  }

  const result: ScannedReceiptMulti = await response.json()
  console.log("[scan-receipt] Backend parsed multi-transactions:", result)
  return result
}