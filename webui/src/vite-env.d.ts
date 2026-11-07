/// <reference types="vite/client" />

interface Window {
  opsDesktop?: {
    isDesktop: boolean
    openSessionWindow: (sessionId: string) => Promise<boolean>
    getApiToken?: () => Promise<string | null>
  }
}
