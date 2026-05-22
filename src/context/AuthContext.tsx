// src/context/AuthContext.tsx
import { createContext, useContext, useEffect, useState, type ReactNode } from "react"
import { onAuthStateChanged, signOut } from "firebase/auth"
import type { User } from "firebase/auth"
import { auth } from "@/firebase/firebase"
import {
  clearScopedSupabase,
  getScopedSupabase,
  startSupabaseKeepAlive,
  supabase,
} from "@/lib/supabase"

type AuthContextType = {
  user: User | null
  loading: boolean
  loggingOut: boolean
  supabaseReady: boolean
  logOut: () => Promise<void>
}

const AuthContext = createContext<AuthContextType>({
  user: null,
  loading: true,
  loggingOut: false,
  supabaseReady: false,
  logOut: async () => {},
})

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(() => auth.currentUser)
  const [loading, setLoading] = useState(true)
  const [loggingOut, setLoggingOut] = useState(false)
  const [supabaseReady, setSupabaseReady] = useState(false)

  useEffect(() => {
    const unsubscribe = onAuthStateChanged(auth, async (firebaseUser) => {
      if (firebaseUser) {
        setUser(firebaseUser)
        setSupabaseReady(false)

        try {
          startSupabaseKeepAlive()

          const { error } = await supabase.rpc("upsert_user_profile", {
            p_uid: firebaseUser.uid,
            p_full_name:
              firebaseUser.displayName ??
              firebaseUser.email?.split("@")[0] ??
              "User",
          })

          if (error) console.error("Supabase upsert error:", error.message)

          await getScopedSupabase(firebaseUser.uid, { force: true })
          setSupabaseReady(true)
        } catch (err) {
          console.error("Scoped Supabase setup failed:", err)
          // Keep app usable; individual data operations will re-attempt scoping.
          setSupabaseReady(true)
        }
      } else {
        clearScopedSupabase()
        setUser(null)
        setSupabaseReady(false)
      }

      setLoading(false)
      setLoggingOut(false)
    })

    return () => unsubscribe()
  }, [])

  const logOut = async () => {
    setLoggingOut(true)
    setSupabaseReady(false)
    await signOut(auth)
    setLoggingOut(false)
  }

  return (
    <AuthContext.Provider value={{ user, loading, loggingOut, supabaseReady, logOut }}>
      {children}
    </AuthContext.Provider>
  )
}

export function useAuth() {
  return useContext(AuthContext)
}
