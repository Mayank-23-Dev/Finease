import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react"
import { apiFetch } from "@/lib/api-client"
import { useAuth } from "@/context/AuthContext"
import {
  computeBudgetSpent,
  isBudgetActiveForMonth,
  normalizeBudgetDuration,
} from "@/lib/budget-utils"
import type {
  Budget,
  BudgetInput,
  BudgetUpdateInput,
  Transaction,
  TransactionInput,
  TransactionUpdateInput,
} from "@/types/finance"

type FinancialContextValue = {
  transactions: Transaction[]
  transactionsLoading: boolean
  transactionsError: string | null
  addTransaction: (t: TransactionInput) => Promise<{ error?: string; data?: Transaction } | undefined>
  updateTransaction: (id: number, updates: TransactionUpdateInput) => Promise<{ error?: string; data?: Transaction } | undefined>
  deleteTransaction: (id: number) => Promise<void>
  refetchTransactions: () => Promise<void>

  budgets: Budget[]
  budgetsLoading: boolean
  budgetsError: string | null
  addBudget: (input: BudgetInput) => Promise<{ error?: string; data?: Budget } | undefined>
  updateBudget: (id: string, updates: BudgetUpdateInput) => Promise<{ error?: string; data?: Budget } | undefined>
  deleteBudget: (id: string) => Promise<void>
  refetchBudgets: () => Promise<void>

  selectedMonth: string
  setSelectedMonth: (month: string) => void
  totalCap: number | null
  setMonthlyTotalCap: (cap: number | null) => Promise<{ error?: string }>
}

const FinancialContext = createContext<FinancialContextValue | null>(null)

function getCurrentMonth(): string {
  const now = new Date()
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`
}

function getMonthStorageKey(uid: string): string {
  return `finease:selectedMonth:${uid}`
}

function readPersistedSelectedMonth(uid: string): string {
  if (typeof window === "undefined") return getCurrentMonth()
  const value = window.localStorage.getItem(getMonthStorageKey(uid))
  return /^\d{4}-\d{2}$/.test(value ?? "") ? (value as string) : getCurrentMonth()
}

function writePersistedSelectedMonth(uid: string, month: string): void {
  if (typeof window === "undefined") return
  window.localStorage.setItem(getMonthStorageKey(uid), month)
}

async function syncBudgetThresholdAlerts(
  month: string,
  budgets: Budget[]
): Promise<void> {
  const threshold = 80
  const monthStart = `${month}-01T00:00:00.000Z`

  try {
    const existingRows = await apiFetch<Array<{ metadata?: Record<string, unknown>; created_at: string }>>(
      "/api/notifications"
    )

    const existingKeys = new Set<string>()
    for (const row of existingRows ?? []) {
      if (row.created_at && row.created_at >= monthStart) {
        const maybeKey = row.metadata?.alert_key
        if (typeof maybeKey === "string") existingKeys.add(maybeKey)
      }
    }

    for (const budget of budgets) {
      if (budget.amount <= 0) continue

      const percentUsed = (budget.spent / budget.amount) * 100
      if (percentUsed < threshold) continue

      const alertKey = `budget-threshold:${month}:${budget.category}:${Math.round(threshold)}`
      if (existingKeys.has(alertKey)) continue

      const title =
        percentUsed >= 100
          ? `Budget exceeded: ${budget.category}`
          : `Budget threshold reached: ${budget.category}`

      const message = `You've used ${percentUsed.toFixed(0)}% of ${budget.category} budget (Rs.${budget.spent.toLocaleString(
        "en-IN"
      )} of Rs.${budget.amount.toLocaleString("en-IN")}).`

      await apiFetch("/api/notifications", {
        method: "POST",
        body: {
          type: "budget_alert",
          title,
          message,
          metadata: {
            alert_key: alertKey,
            threshold,
            category: budget.category,
            spent: budget.spent,
            budget: budget.amount,
          },
          read: false,
        },
      })

      existingKeys.add(alertKey)
    }
  } catch (err) {
    console.warn("[syncBudgetThresholdAlerts] Notice:", err)
  }
}

async function upsertYearlySummaryIfNeeded(
  month: string,
  allBudgets: Budget[],
  allTransactions: Transaction[]
): Promise<void> {
  if (!month.endsWith("-01")) return

  const year = Number(month.slice(0, 4)) - 1
  const yearPrefix = `${year}-`

  const budgetByCategory = new Map<string, number>()
  allBudgets.forEach((budget) => {
    if (!budget.month.startsWith(yearPrefix)) return
    budgetByCategory.set(
      budget.category,
      (budgetByCategory.get(budget.category) ?? 0) + Number(budget.amount || 0)
    )
  })

  const spentByCategory = new Map<string, number>()
  allTransactions
    .filter((tx) => tx.type === "Debit" && tx.date.startsWith(yearPrefix))
    .forEach((tx) => {
      spentByCategory.set(
        tx.category,
        (spentByCategory.get(tx.category) ?? 0) + Number(tx.amount || 0)
      )
    })

  const categories = new Set([
    ...Array.from(budgetByCategory.keys()),
    ...Array.from(spentByCategory.keys()),
  ])

  if (categories.size === 0) return

  const payload = Array.from(categories).map((category) => ({
    year,
    category,
    total_budget: budgetByCategory.get(category) ?? 0,
    total_spent: spentByCategory.get(category) ?? 0,
  }))

  try {
    await apiFetch("/api/notifications/yearly-summary", {
      method: "POST",
      body: { payload },
    })
  } catch (err) {
    console.warn("[upsertYearlySummaryIfNeeded] Notice:", err)
  }
}

async function createTransactionNotification(
  tx: Pick<Transaction, "transaction" | "amount" | "type" | "category">
): Promise<void> {
  const action = tx.type === "Credit" ? "received" : "spent"
  const title = tx.type === "Credit" ? "Income logged" : "Expense logged"
  const message = `You ${action} Rs.${Number(tx.amount || 0).toLocaleString("en-IN")} for ${tx.transaction} (${tx.category}).`

  try {
    await apiFetch("/api/notifications", {
      method: "POST",
      body: {
        type: "transaction",
        title,
        message,
        metadata: {
          transaction: tx.transaction,
          amount: tx.amount,
          category: tx.category,
          entry_type: tx.type,
        },
        read: false,
      },
    })
  } catch (err) {
    console.warn("[createTransactionNotification] Notice:", err)
  }
}

export function FinancialProvider({ children }: { children: ReactNode }) {
  const { user } = useAuth()

  const [transactions, setTransactions] = useState<Transaction[]>([])
  const [transactionsLoading, setTransactionsLoading] = useState(true)
  const [transactionsError, setTransactionsError] = useState<string | null>(null)

  const [allBudgetRows, setAllBudgetRows] = useState<Budget[]>([])
  const [budgetsLoading, setBudgetsLoading] = useState(true)
  const [budgetsError, setBudgetsError] = useState<string | null>(null)

  const [selectedMonth, setSelectedMonthState] = useState<string>(getCurrentMonth)
  const [totalCapByMonth, setTotalCapByMonth] = useState<Record<string, number | null>>({})

  useEffect(() => {
    if (!user?.uid) {
      setSelectedMonthState(getCurrentMonth())
      return
    }
    setSelectedMonthState(readPersistedSelectedMonth(user.uid))
  }, [user?.uid])

  const setSelectedMonth = useCallback(
    (month: string) => {
      setSelectedMonthState(month)
      if (user?.uid) writePersistedSelectedMonth(user.uid, month)
    },
    [user?.uid]
  )

  const refetchTransactions = useCallback(async () => {
    if (!user) return

    setTransactionsLoading(true)
    setTransactionsError(null)

    try {
      const data = await apiFetch<Transaction[]>("/api/transactions")
      setTransactions(data ?? [])
    } catch (err: any) {
      setTransactionsError(err.message || "Failed to load transactions")
    } finally {
      setTransactionsLoading(false)
    }
  }, [user])

  const refetchBudgets = useCallback(async () => {
    if (!user) return

    setBudgetsLoading(true)
    setBudgetsError(null)

    try {
      const data = await apiFetch<Budget[]>("/api/budgets")
      const normalized = (data ?? []).map((row) => ({
        ...row,
        amount: Number(row.amount) || 0,
        spent: Number(row.spent) || 0,
        duration: normalizeBudgetDuration(row.duration),
      })) as Budget[]

      setAllBudgetRows(normalized)
    } catch (err: any) {
      setBudgetsError(err.message || "Failed to load budgets")
    } finally {
      setBudgetsLoading(false)
    }
  }, [user])

  const refetchMonthCap = useCallback(async () => {
    if (!user) return
    const month = selectedMonth

    try {
      const res = await apiFetch<{ total_cap: number | null }>(`/api/budgets/caps/${encodeURIComponent(month)}`)
      setTotalCapByMonth((prev) => ({
        ...prev,
        [month]: res.total_cap ?? null,
      }))
    } catch (err: any) {
      setBudgetsError(err.message || "Failed to load monthly cap")
    }
  }, [user, selectedMonth])

  useEffect(() => {
    if (!user) {
      setTransactions([])
      setAllBudgetRows([])
      setTotalCapByMonth({})
      setTransactionsLoading(false)
      setBudgetsLoading(false)
      return
    }

    void Promise.all([refetchTransactions(), refetchBudgets(), refetchMonthCap()])
  }, [user, refetchTransactions, refetchBudgets, refetchMonthCap])

  const budgets = useMemo(() => {
    const activeRows = allBudgetRows.filter((budget) =>
      isBudgetActiveForMonth(budget, selectedMonth)
    )

    const dedupedByCategory = new Map<string, Budget>()
    for (const row of activeRows) {
      const existing = dedupedByCategory.get(row.category)
      if (!existing || row.month >= existing.month) {
        dedupedByCategory.set(row.category, row)
      }
    }

    const visibleBudgets = Array.from(dedupedByCategory.values())
    const spentByBudgetId = computeBudgetSpent(visibleBudgets, transactions, selectedMonth)

    return visibleBudgets.map((budget) => ({
      ...budget,
      spent: spentByBudgetId.get(budget.id) ?? 0,
    }))
  }, [allBudgetRows, transactions, selectedMonth])

  const totalCap = totalCapByMonth[selectedMonth] ?? null

  useEffect(() => {
    if (!user?.uid || budgetsLoading) return
    void syncBudgetThresholdAlerts(selectedMonth, budgets)
    void upsertYearlySummaryIfNeeded(selectedMonth, allBudgetRows, transactions)
  }, [
    user?.uid,
    selectedMonth,
    budgets,
    budgetsLoading,
    allBudgetRows,
    transactions,
  ])

  // Periodic passive sync and window focus sync (replacing Realtime websocket)
  useEffect(() => {
    if (!user) return

    const handleFocus = () => {
      void refetchTransactions()
      void refetchBudgets()
    }

    window.addEventListener("focus", handleFocus)
    const interval = setInterval(() => {
      void refetchTransactions()
      void refetchBudgets()
    }, 45000)

    return () => {
      window.removeEventListener("focus", handleFocus)
      clearInterval(interval)
    }
  }, [user, refetchTransactions, refetchBudgets])

  const addTransaction = useCallback(
    async (t: TransactionInput) => {
      if (!user) return { error: "Please log in to add transactions." }

      try {
        const data = await apiFetch<Transaction>("/api/transactions", {
          method: "POST",
          body: t,
        })

        setTransactions((prev) => {
          const exists = prev.some((row) => row.id === data.id)
          return exists ? prev : [data, ...prev]
        })

        void createTransactionNotification(data).catch(() => undefined)
        return { data }
      } catch (err: any) {
        const message = err.message || "Failed to add transaction"
        setTransactionsError(message)
        return { error: message }
      }
    },
    [user]
  )

  const updateTransaction = useCallback(
    async (id: number, updates: TransactionUpdateInput) => {
      if (!user) return { error: "Please log in to update transactions." }

      try {
        const data = await apiFetch<Transaction>(`/api/transactions/${id}`, {
          method: "PUT",
          body: updates,
        })

        setTransactions((prev) =>
          prev.map((row) => (row.id === id ? { ...row, ...data } : row))
        )

        return { data }
      } catch (err: any) {
        const message = err.message || "Failed to update transaction"
        setTransactionsError(message)
        return { error: message }
      }
    },
    [user]
  )

  const deleteTransaction = useCallback(
    async (id: number) => {
      if (!user) return

      try {
        await apiFetch(`/api/transactions/${id}`, {
          method: "DELETE",
        })

        setTransactions((prev) => prev.filter((row) => row.id !== id))
      } catch (err: any) {
        setTransactionsError(err.message || "Failed to delete transaction")
      }
    },
    [user]
  )

  const addBudget = useCallback(
    async (input: BudgetInput) => {
      if (!user) return { error: "Please log in to add budgets." }

      const normalizedDuration = normalizeBudgetDuration(input.duration)

      try {
        const data = await apiFetch<Budget>("/api/budgets", {
          method: "POST",
          body: {
            category: input.category,
            amount: input.amount,
            month: selectedMonth,
            duration: normalizedDuration,
          },
        })

        const normalized: Budget = {
          ...data,
          amount: Number(data.amount) || 0,
          spent: Number(data.spent) || 0,
          duration: normalizeBudgetDuration(data.duration),
        }

        setAllBudgetRows((prev) => {
          const index = prev.findIndex((row) => row.id === normalized.id)
          if (index === -1) return [...prev, normalized]
          const next = [...prev]
          next[index] = normalized
          return next
        })

        return { data: normalized }
      } catch (err: any) {
        const message = err.message || "Failed to create budget"
        setBudgetsError(message)
        return { error: message }
      }
    },
    [user, selectedMonth]
  )

  const updateBudget = useCallback(
    async (id: string, updates: BudgetUpdateInput) => {
      if (!user) return { error: "Please log in to update budgets." }

      try {
        const data = await apiFetch<Budget>(`/api/budgets/${id}`, {
          method: "PUT",
          body: {
            category: updates.category,
            amount: updates.amount,
            duration: normalizeBudgetDuration(updates.duration),
          },
        })

        const normalized: Budget = {
          ...data,
          amount: Number(data.amount) || 0,
          spent: Number(data.spent) || 0,
          duration: normalizeBudgetDuration(data.duration),
        }

        setAllBudgetRows((prev) => prev.map((row) => (row.id === id ? normalized : row)))
        return { data: normalized }
      } catch (err: any) {
        const message = err.message || "Failed to update budget"
        setBudgetsError(message)
        return { error: message }
      }
    },
    [user]
  )

  const deleteBudget = useCallback(
    async (id: string) => {
      if (!user) return

      try {
        await apiFetch(`/api/budgets/${id}`, {
          method: "DELETE",
        })

        setAllBudgetRows((prev) => prev.filter((row) => row.id !== id))
      } catch (err: any) {
        setBudgetsError(err.message || "Failed to delete budget")
      }
    },
    [user]
  )

  const setMonthlyTotalCap = useCallback(
    async (cap: number | null) => {
      if (!user) return { error: "Please log in to configure budget cap." }

      try {
        await apiFetch("/api/budgets/caps", {
          method: "POST",
          body: { month: selectedMonth, total_cap: cap },
        })

        setTotalCapByMonth((prev) => ({ ...prev, [selectedMonth]: cap }))
        return {}
      } catch (err: any) {
        return { error: err.message || "Failed to set budget cap" }
      }
    },
    [user, selectedMonth]
  )

  const value = useMemo<FinancialContextValue>(
    () => ({
      transactions,
      transactionsLoading,
      transactionsError,
      addTransaction,
      updateTransaction,
      deleteTransaction,
      refetchTransactions,

      budgets,
      budgetsLoading,
      budgetsError,
      addBudget,
      updateBudget,
      deleteBudget,
      refetchBudgets,

      selectedMonth,
      setSelectedMonth,
      totalCap,
      setMonthlyTotalCap,
    }),
    [
      transactions,
      transactionsLoading,
      transactionsError,
      addTransaction,
      updateTransaction,
      deleteTransaction,
      refetchTransactions,
      budgets,
      budgetsLoading,
      budgetsError,
      addBudget,
      updateBudget,
      deleteBudget,
      refetchBudgets,
      selectedMonth,
      setSelectedMonth,
      totalCap,
      setMonthlyTotalCap,
    ]
  )

  return <FinancialContext.Provider value={value}>{children}</FinancialContext.Provider>
}

export function useFinancialContext(): FinancialContextValue {
  const ctx = useContext(FinancialContext)
  if (!ctx) throw new Error("useFinancialContext must be used inside FinancialProvider")
  return ctx
}