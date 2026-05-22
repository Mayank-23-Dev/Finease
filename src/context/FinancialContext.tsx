import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react"
import { getScopedSupabase, supabase } from "@/lib/supabase"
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
  firebaseUid: string,
  month: string,
  budgets: Budget[]
): Promise<void> {
  try {
    await getScopedSupabase(firebaseUid, { force: true })
  } catch {
    return
  }
  const threshold = 80

  const monthStart = `${month}-01T00:00:00.000Z`
  const { data: existingRows } = await supabase
    .from("notifications")
    .select("metadata")
    .eq("firebase_uid", firebaseUid)
    .eq("type", "budget_alert")
    .gte("created_at", monthStart)

  const existingKeys = new Set<string>()
  for (const row of existingRows ?? []) {
    const maybeKey = (row as { metadata?: Record<string, unknown> }).metadata?.alert_key
    if (typeof maybeKey === "string") existingKeys.add(maybeKey)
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

    await supabase.from("notifications").insert({
      firebase_uid: firebaseUid,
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
    })

    existingKeys.add(alertKey)
  }
}

async function upsertYearlySummaryIfNeeded(
  uid: string,
  month: string,
  allBudgets: Budget[],
  allTransactions: Transaction[]
): Promise<void> {
  if (!month.endsWith("-01")) return
  try {
    await getScopedSupabase(uid, { force: true })
  } catch {
    return
  }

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
    firebase_uid: uid,
    year,
    category,
    total_budget: budgetByCategory.get(category) ?? 0,
    total_spent: spentByCategory.get(category) ?? 0,
  }))

  await supabase
    .from("yearly_budget_summary")
    .upsert(payload, { onConflict: "firebase_uid,year,category" })
}

async function createTransactionNotification(
  firebaseUid: string,
  tx: Pick<Transaction, "transaction" | "amount" | "type" | "category">
): Promise<void> {
  const action = tx.type === "Credit" ? "received" : "spent"
  const title = tx.type === "Credit" ? "Income logged" : "Expense logged"
  const message = `You ${action} Rs.${Number(tx.amount || 0).toLocaleString("en-IN")} for ${tx.transaction} (${tx.category}).`
  await supabase.from("notifications").insert({
    firebase_uid: firebaseUid,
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
  })
}

export function FinancialProvider({ children }: { children: ReactNode }) {
  const { user, supabaseReady } = useAuth()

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

  const ensureUserScope = useCallback(async () => {
    if (!user?.uid) return { error: "Not logged in" as const }
    try {
      await getScopedSupabase(user.uid, { force: true })
      return { error: null as string | null }
    } catch (err) {
      const message = err instanceof Error ? err.message : "Failed to scope Supabase session."
      return { error: message }
    }
  }, [user?.uid])

  const refetchTransactions = useCallback(async () => {
    if (!user || !supabaseReady) return

    setTransactionsLoading(true)
    setTransactionsError(null)

    const scope = await ensureUserScope()
    if (scope.error) {
      setTransactionsError(scope.error)
      setTransactionsLoading(false)
      return
    }

    const { data, error } = await supabase
      .from("transactions")
      .select("*")
      .eq("firebase_uid", user.uid)
      .order("date", { ascending: false })

    if (error) {
      setTransactionsError(error.message)
    } else {
      setTransactions((data ?? []) as Transaction[])
    }

    setTransactionsLoading(false)
  }, [user, supabaseReady, ensureUserScope])

  const refetchBudgets = useCallback(async () => {
    if (!user || !supabaseReady) return

    setBudgetsLoading(true)
    setBudgetsError(null)

    const scope = await ensureUserScope()
    if (scope.error) {
      setBudgetsError(scope.error)
      setBudgetsLoading(false)
      return
    }

    const { data, error } = await supabase
      .from("budgets")
      .select("*")
      .eq("firebase_uid", user.uid)
      .order("month", { ascending: true })

    if (error) {
      setBudgetsError(error.message)
      setBudgetsLoading(false)
      return
    }

    const normalized = (data ?? []).map((row) => ({
      ...row,
      amount: Number(row.amount) || 0,
      spent: Number(row.spent) || 0,
      duration: normalizeBudgetDuration(row.duration),
    })) as Budget[]

    setAllBudgetRows(normalized)
    setBudgetsLoading(false)
  }, [user, supabaseReady, ensureUserScope])

  const refetchMonthCap = useCallback(async () => {
    if (!user || !supabaseReady) return
    const month = selectedMonth

    const scope = await ensureUserScope()
    if (scope.error) {
      setBudgetsError(scope.error)
      return
    }

    const { data: capRow } = await supabase
      .from("user_budget_caps")
      .select("total_cap")
      .eq("firebase_uid", user.uid)
      .eq("month", month)
      .maybeSingle()

    setTotalCapByMonth((prev) => ({
      ...prev,
      [month]: capRow?.total_cap ?? null,
    }))
  }, [user, supabaseReady, selectedMonth, ensureUserScope])

  useEffect(() => {
    if (!user) {
      setTransactions([])
      setAllBudgetRows([])
      setTotalCapByMonth({})
      setTransactionsLoading(false)
      setBudgetsLoading(false)
      return
    }

    if (!supabaseReady) {
      setTransactionsLoading(true)
      setBudgetsLoading(true)
      return
    }

    void Promise.all([refetchTransactions(), refetchBudgets()])
  }, [user, supabaseReady, refetchTransactions, refetchBudgets])

  useEffect(() => {
    if (!user || !supabaseReady) return
    void refetchMonthCap()
  }, [user, supabaseReady, selectedMonth, refetchMonthCap])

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
    if (!user?.uid || !supabaseReady || budgetsLoading) return
    void syncBudgetThresholdAlerts(user.uid, selectedMonth, budgets)
    void upsertYearlySummaryIfNeeded(user.uid, selectedMonth, allBudgetRows, transactions)
  }, [
    user?.uid,
    supabaseReady,
    selectedMonth,
    budgets,
    budgetsLoading,
    allBudgetRows,
    transactions,
  ])

  useEffect(() => {
    if (!user || !supabaseReady) return

    const channel = supabase
      .channel(`financial-${user.uid}`)
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "transactions" },
        () => {
          void refetchTransactions()
        }
      )
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "budgets" },
        () => {
          void refetchBudgets()
        }
      )
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "user_budget_caps" },
        () => {
          void refetchMonthCap()
        }
      )
      .subscribe()

    return () => {
      supabase.removeChannel(channel)
    }
  }, [user, supabaseReady, refetchTransactions, refetchBudgets, refetchMonthCap])

  const addTransaction = useCallback(
    async (t: TransactionInput) => {
      if (!user || !supabaseReady) return { error: "Session is still syncing. Please try again." }

      const scope = await ensureUserScope()
      if (scope.error) {
        setTransactionsError(scope.error)
        return { error: scope.error }
      }

      const { data, error } = await supabase
        .from("transactions")
        .insert([{ ...t, firebase_uid: user.uid }])
        .select()
        .single()

      if (error) {
        setTransactionsError(error.message)
        return { error: error.message }
      }

      setTransactions((prev) => {
        const tx = data as Transaction
        const exists = prev.some((row) => row.id === tx.id)
        return exists ? prev : [tx, ...prev]
      })

      void createTransactionNotification(user.uid, data as Transaction).catch(() => undefined)

      return { data: data as Transaction }
    },
    [user, supabaseReady, ensureUserScope]
  )

  const updateTransaction = useCallback(
    async (id: number, updates: TransactionUpdateInput) => {
      if (!user || !supabaseReady) return { error: "Session is still syncing. Please try again." }

      const scope = await ensureUserScope()
      if (scope.error) {
        setTransactionsError(scope.error)
        return { error: scope.error }
      }

      const { data, error } = await supabase
        .from("transactions")
        .update(updates)
        .eq("id", id)
        .eq("firebase_uid", user.uid)
        .select()
        .single()

      if (error) {
        setTransactionsError(error.message)
        return { error: error.message }
      }

      setTransactions((prev) =>
        prev.map((row) => (row.id === id ? ({ ...row, ...(data as Transaction) }) : row))
      )

      return { data: data as Transaction }
    },
    [user, supabaseReady, ensureUserScope]
  )

  const deleteTransaction = useCallback(
    async (id: number) => {
      if (!user || !supabaseReady) return

      const scope = await ensureUserScope()
      if (scope.error) {
        setTransactionsError(scope.error)
        return
      }

      const { error } = await supabase
        .from("transactions")
        .delete()
        .eq("id", id)
        .eq("firebase_uid", user.uid)

      if (error) {
        setTransactionsError(error.message)
        return
      }

      setTransactions((prev) => prev.filter((row) => row.id !== id))
    },
    [user, supabaseReady, ensureUserScope]
  )

  const addBudget = useCallback(
    async (input: BudgetInput) => {
      if (!user || !supabaseReady) return { error: "Session is still syncing. Please try again." }

      const scope = await ensureUserScope()
      if (scope.error) {
        setBudgetsError(scope.error)
        return { error: scope.error }
      }

      const normalizedDuration = normalizeBudgetDuration(input.duration)

      const { data, error } = await supabase
        .from("budgets")
        .upsert(
          {
            firebase_uid: user.uid,
            category: input.category,
            amount: input.amount,
            month: selectedMonth,
            duration: normalizedDuration,
          },
          { onConflict: "firebase_uid,category,month" }
        )
        .select()
        .single()

      if (error) {
        setBudgetsError(error.message)
        return { error: error.message }
      }

      const normalized = {
        ...(data as Budget),
        amount: Number((data as Budget).amount) || 0,
        spent: Number((data as Budget).spent) || 0,
        duration: normalizeBudgetDuration((data as Budget).duration),
      }

      setAllBudgetRows((prev) => {
        const index = prev.findIndex((row) => row.id === normalized.id)
        if (index === -1) return [...prev, normalized]
        const next = [...prev]
        next[index] = normalized
        return next
      })

      return { data: normalized }
    },
    [user, supabaseReady, selectedMonth, ensureUserScope]
  )

  const updateBudget = useCallback(
    async (id: string, updates: BudgetUpdateInput) => {
      if (!user || !supabaseReady) return { error: "Session is still syncing. Please try again." }

      const scope = await ensureUserScope()
      if (scope.error) {
        setBudgetsError(scope.error)
        return { error: scope.error }
      }

      const { data, error } = await supabase
        .from("budgets")
        .update({
          category: updates.category,
          amount: updates.amount,
          duration: normalizeBudgetDuration(updates.duration),
        })
        .eq("id", id)
        .eq("firebase_uid", user.uid)
        .select()
        .single()

      if (error) {
        setBudgetsError(error.message)
        return { error: error.message }
      }

      const normalized = {
        ...(data as Budget),
        amount: Number((data as Budget).amount) || 0,
        spent: Number((data as Budget).spent) || 0,
        duration: normalizeBudgetDuration((data as Budget).duration),
      }

      setAllBudgetRows((prev) => prev.map((row) => (row.id === id ? normalized : row)))
      return { data: normalized }
    },
    [user, supabaseReady, ensureUserScope]
  )

  const deleteBudget = useCallback(
    async (id: string) => {
      if (!user || !supabaseReady) return

      const scope = await ensureUserScope()
      if (scope.error) {
        setBudgetsError(scope.error)
        return
      }

      const { error } = await supabase
        .from("budgets")
        .delete()
        .eq("id", id)
        .eq("firebase_uid", user.uid)

      if (error) {
        setBudgetsError(error.message)
        return
      }

      setAllBudgetRows((prev) => prev.filter((row) => row.id !== id))
    },
    [user, supabaseReady, ensureUserScope]
  )

  const setMonthlyTotalCap = useCallback(
    async (cap: number | null) => {
      if (!user || !supabaseReady) return { error: "Session is still syncing. Please try again." }

      const scope = await ensureUserScope()
      if (scope.error) {
        return { error: scope.error }
      }

      if (cap === null) {
        const { error } = await supabase
          .from("user_budget_caps")
          .delete()
          .eq("firebase_uid", user.uid)
          .eq("month", selectedMonth)

        if (error) return { error: error.message }

        setTotalCapByMonth((prev) => ({ ...prev, [selectedMonth]: null }))
        return {}
      }

      const { error } = await supabase
        .from("user_budget_caps")
        .upsert(
          { firebase_uid: user.uid, month: selectedMonth, total_cap: cap },
          { onConflict: "firebase_uid,month" }
        )

      if (error) return { error: error.message }

      setTotalCapByMonth((prev) => ({ ...prev, [selectedMonth]: cap }))
      return {}
    },
    [user, supabaseReady, selectedMonth, ensureUserScope]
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