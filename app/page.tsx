'use client'

import React, { useState, useCallback, useEffect, useRef } from 'react'
import { ArrowLeft, Delete, Lock } from 'lucide-react'
import { legacyLogin, CONNECTION_ERROR } from '@/lib/auth'
import {
  type Account, MAX_USERNAME_BYTES, changePin, clearPendingCode, createAccount, currentAccount,
  lookupAccount, migrateLegacy, pendingCode, signInWithCode, signOutAccount, unlockAccount, usernameTooLong,
} from '@/lib/account'
import { normalizeRecoveryCode } from '@/lib/vault-recovery'
import { getEntries, createEntry, updateEntry, deleteEntry, exportVault, importVault } from '@/lib/entries'
import { generatePassword, isPasswordBackup } from '@/lib/crypto'


interface Entry {
  id: string
  service: string
  username: string
  password: string
  notes: string
  clientId?: string
}

// 'import' guarda el fichero ya leído mientras se pide la contraseña
type BackupDialog = { mode: 'export' } | { mode: 'import'; content: string }

const MIN_BACKUP_PASSWORD = 12

interface EditingEntry {
  id: string | undefined
  service: string
  username: string
  password: string
  notes: string
  clientId?: string
}

type Screen = 'loading' | 'enter_username' | 'login' | 'code' | 'show_code' | 'list' | 'edit'

// Para qué se pide el PIN: abrir, abrir una cuenta antigua, crear cuenta o fijar uno nuevo
type PinMode = 'unlock' | 'legacy' | 'create' | 'reset'

// Lo que queda por guardar mientras se muestra el código de recuperación
type Pending =
  | { kind: 'create'; pin: string }
  | { kind: 'migrate'; legacyId: string; pin: string; vaultKey: CryptoKey }

const MAX_PIN_ATTEMPTS = 5

// Estilos compartidos entre pantallas
const page = 'min-h-dvh w-full bg-[#F3F7FD] text-[#10203A]'
const button = 'min-h-[52px] px-4 rounded-2xl text-base font-semibold transition-colors disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0B5CD5]'
const primaryButton = `${button} bg-[#0B5CD5] text-white hover:bg-[#0B4CB0]`
const softButton = `${button} bg-[#E3ECF8] hover:bg-[#D3E1F4]`
const textButton = 'min-h-11 px-3 rounded-2xl text-base font-semibold text-[#0B4CB0] hover:bg-[#E3ECF8] transition-colors disabled:opacity-50'
const field = 'block w-full h-[52px] px-[18px] rounded-[18px] text-[17px] placeholder-[#5A6B88] focus:outline-2 focus:outline-[#0B5CD5]'
const fieldLabel = 'block mb-2 text-base font-semibold'
const overlay = 'fixed inset-0 z-50 flex items-center justify-center p-5 bg-[#10203A]/50'
const dialog = 'w-full max-w-sm rounded-[28px] bg-white p-6'

function Logo() {
  return (
    <div className="size-[72px] shrink-0 rounded-[22px] bg-[#0B5CD5] text-white flex items-center justify-center">
      <Lock size={34} aria-hidden="true" />
    </div>
  )
}

export default function PasswordManager() {
  const [screen, setScreen] = useState<Screen>('loading')
  const [username, setUsername] = useState('')
  const [usernameInput, setUsernameInput] = useState('')
  const [pin, setPin] = useState('')
  const [confirmPin, setConfirmPin] = useState('')
  const [pinMode, setPinMode] = useState<PinMode>('unlock')
  const [pinStep, setPinStep] = useState<'enter' | 'confirm'>('enter')
  const [pinError, setPinError] = useState(false)
  const [vaultKey, setVaultKey] = useState<CryptoKey | null>(null)
  const [searchQuery, setSearchQuery] = useState('')
  const [expandedId, setExpandedId] = useState<string | null>(null)
  const [copiedId, setCopiedId] = useState<string | null>(null)
  const [showPassword, setShowPassword] = useState(false)
  const [entries, setEntries] = useState<Entry[]>([])
  const [editingEntry, setEditingEntry] = useState<EditingEntry>({
    id: undefined, service: '', username: '', password: '', notes: '',
  })
  const [entryToDelete, setEntryToDelete] = useState<string | null>(null)
  const [notification, setNotification] = useState<{ message: string, type: 'success' | 'error' } | null>(null);

  const [isSaving, setIsSaving] = useState(false)
  const [unreadable, setUnreadable] = useState(0)
  const [backupDialog, setBackupDialog] = useState<BackupDialog | null>(null)
  const [backupPassword, setBackupPassword] = useState('')
  const [backupConfirm, setBackupConfirm] = useState('')
  // Los refs bloquean al instante; el estado solo llega en el siguiente render
  const busy = useRef(false)
  const createAttempted = useRef(false)
  const toastTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const unlocking = useRef(false)

  const [account, setAccount] = useState<Account | null>(null)
  const [canCreate, setCanCreate] = useState(false)
  const [codeInput, setCodeInput] = useState('')
  const [pending, setPending] = useState<Pending | null>(null)
  const [shownCode, setShownCode] = useState('')
  const [codeConfirm, setCodeConfirm] = useState('')
  const [failedPins, setFailedPins] = useState(0)

  const showToast = useCallback((message: string, type: 'success' | 'error' = 'success') => {
    clearTimeout(toastTimer.current)
    setNotification({ message, type })
    toastTimer.current = setTimeout(() => setNotification(null), type === 'error' ? 7000 : 4000)
  }, [])

  // Evita ejecutar dos operaciones de guardado a la vez
  const runExclusive = useCallback(async (task: () => Promise<void>) => {
    if (busy.current) return
    busy.current = true
    setIsSaving(true)
    try {
      await task()
    } catch (err) {
      console.error(err)
      showToast(err instanceof Error ? err.message : 'Error desconegut', 'error')
    } finally {
      busy.current = false
      setIsSaving(false)
    }
  }, [showToast])

  const reloadEntries = useCallback(async (key: CryptoKey) => {
    const vault = await getEntries(username, key)
    setEntries(vault.entries as Entry[])
    setUnreadable(vault.unreadable)
  }, [username])

  const showError = useCallback(() => {
    setPinError(true)
    setTimeout(() => setPinError(false), 500)
  }, [])

  // Abre la bóveda: carga las claves y muestra la lista
  const openVault = useCallback(async (key: CryptoKey, name: string) => {
    const vault = await getEntries(name, key)
    setEntries(vault.entries as Entry[])
    setUnreadable(vault.unreadable)
    setVaultKey(key)
    setFailedPins(0)
    setPin('')
    setScreen('list')
  }, [])

  const askPin = useCallback((mode: PinMode) => {
    setPinMode(mode)
    setPinStep('enter')
    setPin('')
    setConfirmPin('')
    setScreen('login')
  }, [])

  const goToUsername = useCallback(() => {
    setPin('')
    setConfirmPin('')
    setPinStep('enter')
    setPending(null)
    setScreen('enter_username')
  }, [])

  const askCode = useCallback((allowCreate: boolean) => {
    setCanCreate(allowCreate)
    setCodeInput('')
    setScreen('code')
  }, [])

  // En un móvil sin sesión: cuenta antigua → PIN de siempre; si no → código del papel
  const routeUser = useCallback(async (name: string) => {
    const kind = await lookupAccount(name)
    setUsername(name)
    if (kind === 'legacy') askPin('legacy')
    else askCode(kind === 'unknown')
  }, [askPin, askCode])

  useEffect(() => {
    async function init() {
      try {
        const saved = await currentAccount()
        if (saved) {
          setAccount(saved)
          setUsername(saved.username)
          askPin('unlock')
          return
        }
        const name = localStorage.getItem('claus_username')
        if (name) {
          setUsernameInput(name)
          await routeUser(name)
          return
        }
      } catch {
        showToast(CONNECTION_ERROR, 'error')
      }
      setScreen('enter_username')
    }
    init()
  }, [askPin, routeUser, showToast])

  const twoStep = pinMode === 'create' || pinMode === 'reset'

  const showCode = useCallback((next: Pending) => {
    setPending(next)
    setShownCode(pendingCode(username))
    setCodeConfirm('')
    setPin('')
    setScreen('show_code')
  }, [username])

  const doUnlock = useCallback(async (finalPin: string, finalConfirm: string) => {
    if (unlocking.current) return
    if (twoStep && finalPin !== finalConfirm) {
      showError()
      showToast('Els PIN no coincideixen. Torna-hi.', 'error')
      setPinStep('enter')
      setConfirmPin('')
      setPin('')
      return
    }
    unlocking.current = true
    try {
      if (pinMode === 'unlock' && account) {
        await openVault(await unlockAccount(account, finalPin), account.username)
      } else if (pinMode === 'legacy') {
        const legacy = await legacyLogin(username, finalPin)
        showCode({ kind: 'migrate', legacyId: legacy.id, pin: finalPin, vaultKey: legacy.vaultKey })
      } else if (pinMode === 'create') {
        showCode({ kind: 'create', pin: finalPin })
      } else if (pinMode === 'reset' && account && vaultKey) {
        const updated = await changePin(account, vaultKey, finalPin)
        setAccount(updated)
        await openVault(vaultKey, updated.username)
        showToast('PIN desat.')
      }
    } catch (error) {
      console.error(error)
      showError()
      const message = error instanceof Error && error.message ? error.message : CONNECTION_ERROR
      setPin('')
      if (twoStep) {
        setPinStep('enter')
        setConfirmPin('')
      }
      if (message === 'PIN incorrecte' && pinMode === 'unlock') {
        const failures = failedPins + 1
        setFailedPins(failures)
        if (failures >= MAX_PIN_ATTEMPTS) {
          showToast('Massa intents. Entra amb el codi de recuperació.', 'error')
          askCode(false)
          return
        }
      }
      showToast(message, 'error')
    } finally {
      unlocking.current = false
    }
  }, [pinMode, twoStep, account, vaultKey, username, failedPins, openVault, showCode, askCode, showError, showToast])

  const handlePinPress = useCallback((digit: string) => {
    setPin(prev => {
      if (prev.length >= 6) return prev
      return prev + digit
    })
  }, [])

  // Al llegar a 6 dígitos: confirma (si toca) o comprueba
  useEffect(() => {
    if (pin.length === 6) {
      const timer = setTimeout(() => {
        if (twoStep && pinStep === 'enter') {
          setConfirmPin(pin)
          setPinStep('confirm')
          setPin('')
        } else {
          doUnlock(pin, confirmPin)
        }
      }, 150)

      return () => clearTimeout(timer)
    }
  }, [pin, twoStep, pinStep, confirmPin, doUnlock])

  const handleUsernameSubmit = useCallback(async () => {
    const name = usernameInput.toLowerCase().trim()
    if (!name) return
    try {
      await routeUser(name)
    } catch {
      showToast(CONNECTION_ERROR, 'error')
    }
  }, [usernameInput, routeUser, showToast])

  const handleCodeLogin = useCallback(() => runExclusive(async () => {
    const result = await signInWithCode(username, codeInput)
    setAccount(result.account)
    setVaultKey(result.vaultKey)
    setCodeInput('')
    localStorage.setItem('claus_username', username)
    askPin('reset')
  }), [username, codeInput, runExclusive, askPin])

  const handleCreateAccount = useCallback(() => {
    if (usernameTooLong(username)) {
      showToast(`El nom és massa llarg (màxim ${MAX_USERNAME_BYTES} lletres).`, 'error')
      return
    }
    askPin('create')
  }, [username, askPin, showToast])

  // Tras confirmar que el código está en papel: crea o migra la cuenta
  const handleCodeSaved = useCallback(() => runExclusive(async () => {
    if (!pending) return
    if (normalizeRecoveryCode(codeConfirm) !== normalizeRecoveryCode(shownCode).slice(-4)) {
      throw new Error('Els 4 últims caràcters no coincideixen. Revisa el paper.')
    }
    let saved: Account
    let key: CryptoKey
    if (pending.kind === 'create') {
      const created = await createAccount(username, pending.pin, shownCode)
      saved = created.account
      key = created.vaultKey
    } else {
      saved = await migrateLegacy(username, pending.legacyId, pending.pin, pending.vaultKey, shownCode)
      key = pending.vaultKey
    }
    clearPendingCode(username)
    localStorage.setItem('claus_username', username)
    setAccount(saved)
    setPending(null)
    setShownCode('')
    setCodeConfirm('')
    await openVault(key, saved.username)
    showToast('Compte protegit. Guarda el paper en un lloc segur.')
  }), [pending, codeConfirm, shownCode, username, runExclusive, openVault, showToast])

  const handleSwitchUser = useCallback(() => runExclusive(async () => {
    try {
      await signOutAccount()
    } catch {
      // Sin conexión: la sesión local se borra igualmente
    }
    localStorage.removeItem('claus_username')
    setAccount(null)
    setVaultKey(null)
    setEntries([])
    setUsernameInput('')
    goToUsername()
  }), [runExclusive, goToUsername])

  const handleSaveEntry = useCallback(async () => {
    if (!editingEntry.service.trim() || !editingEntry.username || !editingEntry.password) {
      showToast('Omple el servei, l\'usuari i la contrasenya.', 'error')
      return
    }
    if (!vaultKey) return
    await runExclusive(async () => {
      try {
        if (editingEntry.id) {
          const id = editingEntry.id
          await updateEntry(id, editingEntry, vaultKey)
          setEntries(prev => prev.map(e => e.id === id ? { ...editingEntry, id } : e))
        } else {
          const isRetry = createAttempted.current
          createAttempted.current = true
          const id = await createEntry(username, editingEntry, vaultKey, isRetry)
          setEntries(prev => [...prev.filter(e => e.id !== id), { ...editingEntry, id }])
        }
      } catch (err) {
        console.error(err)
        throw new Error("No s'ha pogut confirmar el guardat. Torna a prémer Guardar: no es duplicarà.")
      }
      createAttempted.current = false
      setScreen('list')
    })
  }, [editingEntry, vaultKey, username, runExclusive, showToast])

  // Si un guardado quedó en duda, recargamos para mostrar lo que hay de verdad
  const handleLeaveEdit = useCallback(async () => {
    if (busy.current) return
    setScreen('list')
    if (createAttempted.current && vaultKey) {
      createAttempted.current = false
      await runExclusive(() => reloadEntries(vaultKey))
    }
  }, [vaultKey, runExclusive, reloadEntries])

  const handleDeleteEntry = useCallback((id: string) => runExclusive(async () => {
    try {
      await deleteEntry(id)
    } catch {
      throw new Error("No s'ha pogut eliminar la clau. Comprova la connexió.")
    }
    setEntries(prev => prev.filter(e => e.id !== id))
    setExpandedId(null)
    setEntryToDelete(null)
    setScreen('list')
  }), [runExclusive])

  const closeBackupDialog = useCallback(() => {
    if (busy.current) return
    setBackupDialog(null)
    setBackupPassword('')
    setBackupConfirm('')
  }, [])

  const importContent = useCallback((content: string, password: string) => runExclusive(async () => {
    if (!vaultKey) return
    const result = await importVault(username, content, vaultKey, password)
    setBackupDialog(null)
    setBackupPassword('')
    showToast(`Importades: ${result.count}. Ja existien: ${result.skipped}.`)
    await reloadEntries(vaultKey)
  }), [vaultKey, username, runExclusive, reloadEntries, showToast])

  const handleExport = useCallback(() => runExclusive(async () => {
    if (!vaultKey) return
    const { content, count, unreadable: damaged } = await exportVault(username, vaultKey, backupPassword)
    const url = URL.createObjectURL(new Blob([content], { type: 'text/plain' }))
    const a = document.createElement('a')
    a.href = url
    a.download = `spany-${username}-${new Date().toISOString().slice(0, 10)}.txt`
    a.click()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
    setBackupDialog(null)
    setBackupPassword('')
    setBackupConfirm('')
    if (damaged > 0) showToast(`Còpia INCOMPLETA: ${damaged} claus no es poden llegir.`, 'error')
    else showToast(`Còpia creada amb ${count} claus.`)
  }), [vaultKey, username, backupPassword, runExclusive, showToast])

  const handleImport = useCallback(async (e: React.ChangeEvent<HTMLInputElement>) => {
    const input = e.target
    const file = input.files?.[0]
    if (!file || !vaultKey) return
    try {
      const content = await file.text()
      if (isPasswordBackup(content)) setBackupDialog({ mode: 'import', content })
      else await importContent(content, '') // Backup antiguo: usa la clave de la bóveda
    } catch {
      showToast("No s'ha pogut llegir el fitxer.", 'error')
    } finally {
      input.value = '' // Permite volver a elegir el mismo fichero
    }
  }, [vaultKey, importContent, showToast])

  const handleGeneratePassword = useCallback(() => {
    setEditingEntry(prev => ({ ...prev, password: generatePassword() }))
  }, [])

  const backupReady = backupDialog?.mode === 'export'
    ? backupPassword.length >= MIN_BACKUP_PASSWORD && backupPassword === backupConfirm
    : backupPassword.length > 0

  const toast = notification && (
    <div role="status" className={`fixed top-5 left-1/2 -translate-x-1/2 z-[60] w-max max-w-[90vw] px-5 py-3.5 rounded-2xl ${notification.type === 'success'
      ? 'bg-[#10203A] text-white'
      : 'bg-[#FCE8E6] text-[#8C1D18]'
      }`}>
      <p className="text-base font-medium flex items-center gap-2">
        {notification.type === 'success' ? '✓' : '✕'} {notification.message}
      </p>
    </div>
  )

  const filteredEntries = entries.filter(e =>
    e.service.toLowerCase().includes(searchQuery.toLowerCase())
  )

  const triggerHaptic = () => {
    if (navigator.vibrate) navigator.vibrate(10)
  }

  const toggleEntry = (id: string) => {
    setShowPassword(false)
    setExpandedId(expandedId === id ? null : id)
  }

  const copyPassword = async (entry: Entry) => {
    try {
      await navigator.clipboard.writeText(entry.password)
      setCopiedId(entry.id)
      setTimeout(() => setCopiedId(null), 2000)
    } catch {
      showToast("No s'ha pogut copiar. Prem Mostra i copia-la a mà.", 'error')
    }
  }

  const deleteDialog = entryToDelete && (
    <div className={overlay}>
      <div role="dialog" aria-modal="true" aria-labelledby="delete-title" className={dialog}>
        <h2 id="delete-title" className="text-2xl font-bold">Eliminar clau</h2>
        <p className="mt-2 mb-6 text-base text-[#4A5B78]">
          Segur que vols eliminar «{entries.find(e => e.id === entryToDelete)?.service}»? No es pot desfer.
        </p>
        <div className="flex gap-3">
          <button onClick={() => setEntryToDelete(null)} disabled={isSaving} className={`${softButton} flex-1`}>
            Cancel·lar
          </button>
          <button onClick={() => handleDeleteEntry(entryToDelete)} disabled={isSaving} className={`${button} flex-1 bg-[#B3261E] text-white hover:bg-[#8C1D18]`}>
            Eliminar
          </button>
        </div>
      </div>
    </div>
  )

  if (screen === 'loading') {
    return (
      <main className={`${page} flex items-center justify-center`}>
        <p className="text-base text-[#4A5B78]">Carregant...</p>
      </main>
    )
  }

  if (screen === 'enter_username') {
    return (
      <main className={`${page} flex items-center justify-center px-6 py-10`}>
        {toast}
        <form
          onSubmit={e => { e.preventDefault(); handleUsernameSubmit() }}
          className="w-full max-w-sm flex flex-col items-center"
        >
          <Logo />
          <h1 className="mt-5 text-[28px] font-bold tracking-tight">sPany</h1>
          <label htmlFor="username" className="mt-1 mb-8 text-[17px] text-[#4A5B78]">Escriu el teu usuari</label>
          <input
            id="username"
            type="text"
            value={usernameInput}
            onChange={e => setUsernameInput(e.target.value.toLowerCase())}
            placeholder="El teu nom"
            autoCapitalize="none"
            autoComplete="username"
            autoFocus
            className={`${field} bg-white mb-4`}
          />
          <button type="submit" className={`${primaryButton} w-full`}>Continuar</button>
        </form>
      </main>
    )
  }

  if (screen === 'login') {
    const texts: Record<PinMode, [string, string]> = {
      unlock: [`Hola, ${username}`, 'Escriu el teu PIN'],
      legacy: [`Hola, ${username}`, 'Escriu el teu PIN'],
      create: [pinStep === 'enter' ? 'Crea el teu PIN' : 'Confirma el PIN', '6 dígits'],
      reset: [pinStep === 'enter' ? 'Tria el teu PIN' : 'Confirma el PIN', pinStep === 'enter' ? 'Pot ser el mateix que abans' : '6 dígits'],
    }
    const [title, subtitle] = texts[pinMode]
    const key = 'h-[clamp(56px,9.5vh,76px)] rounded-3xl bg-white text-[28px] font-semibold hover:bg-[#E3ECF8] active:bg-[#D3E1F4] transition-colors focus-visible:outline-2 focus-visible:outline-[#0B5CD5]'

    return (
      <main className={`${page} flex items-center justify-center px-9 py-6`}>
        {toast}
        <div className={`w-full max-w-xs flex flex-col items-center ${pinError ? 'animate-shake' : ''}`}>
          <Logo />
          <h1 className="mt-4 text-[28px] font-bold tracking-tight text-center break-words max-w-full">{title}</h1>
          <p className="mt-1 text-[17px] text-[#4A5B78]">{subtitle}</p>
          <div role="img" aria-label={`${pin.length} de 6 dígits`} className="flex gap-4 my-7">
            {[0, 1, 2, 3, 4, 5].map(i => (
              <div key={i} className={`size-4 rounded-full border-2 ${i < pin.length ? 'border-[#0B5CD5] bg-[#0B5CD5]' : 'border-[#8A9AB5]'}`} />
            ))}
          </div>
          <div className="grid grid-cols-3 gap-3.5 w-full">
            {['1', '2', '3', '4', '5', '6', '7', '8', '9'].map(num => (
              <button key={num} onClick={() => { triggerHaptic(); handlePinPress(num) }} className={key}>{num}</button>
            ))}
            <div />
            <button onClick={() => { triggerHaptic(); handlePinPress('0') }} className={key}>0</button>
            <button
              onClick={() => { triggerHaptic(); setPin(p => p.slice(0, -1)) }}
              aria-label="Esborra"
              className="rounded-3xl flex items-center justify-center text-[#4A5B78] hover:bg-[#E3ECF8] transition-colors"
            >
              <Delete size={28} />
            </button>
          </div>
          {pinMode === 'unlock' ? (
            <div className="mt-5 flex flex-col items-center">
              <button onClick={() => askCode(false)} className={textButton}>He oblidat el PIN</button>
              <button onClick={handleSwitchUser} className={textButton}>Canviar d&apos;usuari</button>
            </div>
          ) : (
            <button onClick={pinMode === 'reset' ? handleSwitchUser : goToUsername} className={`${textButton} mt-5`}>
              {pinMode === 'reset' ? 'Cancel·lar' : '← Tornar'}
            </button>
          )}
        </div>
        <style>{`
          @keyframes shake {
            0%, 100% { transform: translateX(0); }
            10%, 30%, 50%, 70%, 90% { transform: translateX(-8px); }
            20%, 40%, 60%, 80% { transform: translateX(8px); }
          }
          .animate-shake { animation: shake 0.5s; }
          @media (prefers-reduced-motion: reduce) { .animate-shake { animation: none; } }
        `}</style>
      </main>
    )
  }

  if (screen === 'code') {
    return (
      <main className={`${page} flex items-center justify-center px-6 py-10`}>
        {toast}
        <form
          onSubmit={e => { e.preventDefault(); handleCodeLogin() }}
          className="w-full max-w-sm flex flex-col items-center"
        >
          <Logo />
          <h1 className="mt-5 text-[28px] font-bold tracking-tight text-center break-words max-w-full">Hola, {username}</h1>
          <label htmlFor="recovery-code" className="mt-1 mb-8 text-[17px] text-[#4A5B78] text-center">
            Escriu el codi de recuperació del teu paper
          </label>
          <input
            id="recovery-code"
            type="text"
            value={codeInput}
            onChange={e => setCodeInput(e.target.value)}
            placeholder="XXXX-XXXX-XXXX-XXXX-XXXX-XXXX"
            autoCapitalize="characters"
            autoComplete="off"
            autoCorrect="off"
            spellCheck={false}
            autoFocus
            className={`${field} bg-white mb-4 font-mono text-[15px] text-center`}
          />
          <button type="submit" disabled={isSaving || !codeInput.trim()} className={`${primaryButton} w-full`}>
            {isSaving ? 'Comprovant...' : 'Entrar'}
          </button>
          {canCreate && (
            <button type="button" onClick={handleCreateAccount} disabled={isSaving} className={`${textButton} mt-4 text-center`}>
              Crear un compte nou «{username}»
            </button>
          )}
          <button type="button" onClick={account ? () => askPin('unlock') : goToUsername} disabled={isSaving} className={`${textButton} mt-2`}>
            ← Tornar
          </button>
        </form>
      </main>
    )
  }

  if (screen === 'show_code') {
    const groups = shownCode.split('-')
    return (
      <main className={`${page} flex items-center justify-center px-6 py-10`}>
        {toast}
        <form
          onSubmit={e => { e.preventDefault(); handleCodeSaved() }}
          className="w-full max-w-sm flex flex-col"
        >
          <h1 className="text-[28px] font-bold tracking-tight">El teu codi de recuperació</h1>
          <p className="mt-2 text-[17px] text-[#4A5B78]">
            Apunta&apos;l en un paper i guarda&apos;l en un lloc segur. Serveix per entrar en un mòbil nou o si oblides el PIN.
          </p>
          <p className="my-6 p-5 rounded-3xl bg-white font-mono text-[26px] font-semibold text-center leading-relaxed tracking-wider">
            {groups.slice(0, 3).join(' ')}<br />{groups.slice(3).join(' ')}
          </p>
          <p className="p-4 rounded-2xl bg-[#FCE8E6] text-[#8C1D18] text-base">
            Sense aquest codi i sense el PIN, les claus no es poden recuperar. No el guardis dins de sPany.
          </p>
          <label htmlFor="code-confirm" className={`${fieldLabel} mt-6`}>Per confirmar, escriu els 4 últims caràcters</label>
          <input
            id="code-confirm"
            type="text"
            value={codeConfirm}
            onChange={e => setCodeConfirm(e.target.value)}
            maxLength={4}
            autoCapitalize="characters"
            autoComplete="off"
            autoCorrect="off"
            spellCheck={false}
            className={`${field} bg-white font-mono tracking-widest`}
          />
          <button type="submit" disabled={isSaving || codeConfirm.trim().length < 4} className={`${primaryButton} w-full mt-4`}>
            {isSaving ? 'Protegint el compte...' : "Ja l'he apuntat"}
          </button>
          <button type="button" onClick={goToUsername} disabled={isSaving} className={`${textButton} mt-2 self-center`}>
            ← Tornar
          </button>
        </form>
      </main>
    )
  }

  if (screen === 'list') {
    return (
      <main className={page}>
        {toast}
        <div className="max-w-xl mx-auto px-5 pb-32">
          <div className="sticky top-0 z-20 bg-[#F3F7FD] pt-8 pb-4">
            <div className="flex items-center justify-between gap-3">
              <h1 className="text-[30px] font-bold tracking-tight">Les meves claus</h1>
              <button
                onClick={() => {
                  // Destruimos la llave maestra en memoria por seguridad
                  setVaultKey(null)
                  setEntries([])
                  setUnreadable(0)
                  setExpandedId(null)
                  setShowPassword(false)
                  setSearchQuery('')
                  askPin('unlock')
                }}
                title="Tancar sessió / Bloquejar"
                aria-label="Tancar sessió / Bloquejar"
                className="size-12 shrink-0 rounded-2xl bg-white flex items-center justify-center hover:bg-[#E3ECF8] transition-colors"
              >
                <Lock size={22} />
              </button>
            </div>
            <input
              type="search"
              aria-label="Cerca un servei"
              placeholder="Cerca un servei"
              value={searchQuery}
              onChange={e => setSearchQuery(e.target.value)}
              className={`${field} bg-[#E3ECF8] mt-4`}
            />
          </div>

          {unreadable > 0 && (
            <p className="mb-3 p-4 rounded-2xl bg-[#FCE8E6] text-[#8C1D18] text-base">
              {unreadable} {unreadable === 1 ? 'clau no es pot' : 'claus no es poden'} desxifrar. No s&apos;han esborrat: no eliminis res i demana ajuda.
            </p>
          )}

          <ul className="space-y-2.5">
            {filteredEntries.map(entry => {
              const open = expandedId === entry.id
              const copied = copiedId === entry.id
              return (
                <li key={entry.id} className="rounded-3xl bg-white p-3.5">
                  <div className="flex items-center gap-2">
                    <button
                      onClick={() => toggleEntry(entry.id)}
                      aria-expanded={open}
                      className="flex-1 min-w-0 flex items-center gap-3.5 text-left rounded-2xl focus-visible:outline-2 focus-visible:outline-[#0B5CD5]"
                    >
                      <span aria-hidden="true" className={`size-[46px] shrink-0 rounded-[15px] flex items-center justify-center text-xl font-bold ${open ? 'bg-[#0B5CD5] text-white' : 'bg-[#E3ECF8] text-[#0B4CB0]'}`}>
                        {Array.from(entry.service.trim())[0]?.toUpperCase()}
                      </span>
                      <span className="min-w-0">
                        <span className={`entry-service block text-lg font-semibold ${open ? 'break-words' : 'truncate'}`}>{entry.service}</span>
                        <span className={`block text-[15px] text-[#4A5B78] ${open ? 'break-all' : 'truncate'}`}>{entry.username}</span>
                      </span>
                    </button>
                    {open ? (
                      <button
                        onClick={() => {
                          setEditingEntry({ id: entry.id, service: entry.service, username: entry.username, password: entry.password, notes: entry.notes, clientId: entry.clientId })
                          createAttempted.current = false
                          setShowPassword(false)
                          setScreen('edit')
                        }}
                        className={textButton}
                      >
                        Edita
                      </button>
                    ) : (
                      <button
                        onClick={() => copyPassword(entry)}
                        aria-label={`Copia la contrasenya de ${entry.service}`}
                        className={`min-h-11 px-3.5 rounded-[14px] text-[15px] font-semibold transition-colors ${copied ? 'bg-[#D9F2E3] text-[#12613A]' : 'bg-[#E3ECF8] text-[#0B4CB0] hover:bg-[#D3E1F4]'}`}
                      >
                        {copied ? 'Copiat!' : 'Copia'}
                      </button>
                    )}
                  </div>

                  {open && (
                    <div className="mt-3.5 space-y-3">
                      <p className="px-4 py-3.5 rounded-2xl bg-[#F3F7FD] text-xl break-all">
                        {showPassword ? entry.password : <span aria-label="Contrasenya oculta" className="tracking-[3px]">••••••••••••</span>}
                      </p>
                      {entry.notes && <p className="text-base text-[#4A5B78] whitespace-pre-wrap break-words">{entry.notes}</p>}
                      <div className="flex gap-2.5">
                        <button onClick={() => setShowPassword(!showPassword)} className={`${softButton} flex-1`}>
                          {showPassword ? 'Amaga' : 'Mostra'}
                        </button>
                        <button onClick={() => copyPassword(entry)} className={`${primaryButton} flex-[2]`}>
                          {copied ? 'Copiat!' : 'Copia contrasenya'}
                        </button>
                      </div>
                    </div>
                  )}
                </li>
              )
            })}
          </ul>

          {filteredEntries.length === 0 && (
            <div className="py-16 text-center">
              <p className="text-lg font-semibold">
                {entries.length === 0 ? 'Encara no tens cap clau' : 'Cap resultat trobat'}
              </p>
              <p className="mt-1 text-base text-[#4A5B78]">
                {entries.length === 0 ? 'Prem «Afegeix una clau» per guardar la primera.' : 'Prova a cercar amb unes altres paraules.'}
              </p>
            </div>
          )}

          <div className="mt-8 text-center">
            <p className="text-[15px] text-[#4A5B78]">Recorda exportar una còpia cada vegada que afegeixis una clau.</p>
            <div className="mt-2 flex justify-center gap-2">
              <button onClick={() => setBackupDialog({ mode: 'export' })} disabled={isSaving} className={textButton}>Exportar</button>
              <label className={`${textButton} inline-flex items-center cursor-pointer focus-within:outline-2 focus-within:outline-[#0B5CD5]`}>
                Importar
                <input type="file" accept=".txt" onChange={handleImport} disabled={isSaving} className="sr-only" />
              </label>
            </div>
          </div>
        </div>

        <div className="fixed bottom-0 inset-x-0 z-20 bg-[#F3F7FD] px-5 pt-3 pb-[max(1.25rem,env(safe-area-inset-bottom))]">
          <button
            onClick={() => {
              setEditingEntry({ id: undefined, service: '', username: '', password: '', notes: '', clientId: crypto.randomUUID() })
              createAttempted.current = false
              setShowPassword(false)
              setScreen('edit')
            }}
            className="block w-full max-w-[33.5rem] mx-auto h-[60px] rounded-[20px] bg-[#10203A] text-white text-lg font-semibold hover:bg-[#1E3459] transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0B5CD5]"
          >
            Afegeix una clau
          </button>
        </div>

        {/* MODAL DE CONTRASEÑA DEL BACKUP */}
        {backupDialog && (
          <div className={overlay}>
            <form
              role="dialog"
              aria-modal="true"
              aria-labelledby="backup-title"
              onSubmit={e => {
                e.preventDefault()
                if (!backupReady) return
                if (backupDialog.mode === 'export') handleExport()
                else importContent(backupDialog.content, backupPassword)
              }}
              className={dialog}
            >
              <h2 id="backup-title" className="text-2xl font-bold">
                {backupDialog.mode === 'export' ? 'Exportar còpia' : 'Importar còpia'}
              </h2>
              <p className="mt-2 mb-4 text-base text-[#4A5B78]">
                {backupDialog.mode === 'export'
                  ? `Tria una contrasenya de mínim ${MIN_BACKUP_PASSWORD} caràcters i guarda-la: sense ella la còpia no es pot obrir.`
                  : 'Introdueix la contrasenya amb què vas crear la còpia.'}
              </p>
              <input type="password" aria-label="Contrasenya de la còpia" value={backupPassword} onChange={e => setBackupPassword(e.target.value)} placeholder="Contrasenya de la còpia" autoComplete="off" autoFocus className={`${field} bg-[#F3F7FD] mb-3`} />
              {backupDialog.mode === 'export' && (
                <input type="password" aria-label="Repeteix la contrasenya" value={backupConfirm} onChange={e => setBackupConfirm(e.target.value)} placeholder="Repeteix la contrasenya" autoComplete="off" className={`${field} bg-[#F3F7FD] mb-3`} />
              )}
              <div className="flex gap-3 mt-3">
                <button type="button" onClick={closeBackupDialog} disabled={isSaving} className={`${softButton} flex-1`}>Cancel·lar</button>
                <button type="submit" disabled={!backupReady || isSaving} className={`${primaryButton} flex-1`}>
                  {backupDialog.mode === 'export' ? 'Exportar' : 'Importar'}
                </button>
              </div>
            </form>
          </div>
        )}
      </main>
    )
  }

  const setEditField = (name: 'service' | 'username' | 'password' | 'notes', value: string) =>
    setEditingEntry(prev => ({ ...prev, [name]: value }))

  return (
    <main className={page}>
      {toast}
      <div className="max-w-xl mx-auto px-5 pt-8 pb-10">
        <div className="flex items-center gap-3 mb-6">
          <button onClick={handleLeaveEdit} disabled={isSaving} aria-label="Tornar" className="size-12 shrink-0 rounded-2xl bg-white flex items-center justify-center hover:bg-[#E3ECF8] transition-colors disabled:opacity-50">
            <ArrowLeft size={22} />
          </button>
          <h1 className="text-[30px] font-bold tracking-tight">{editingEntry.id ? 'Editar clau' : 'Nova clau'}</h1>
        </div>

        <form onSubmit={e => { e.preventDefault(); handleSaveEntry() }} className="space-y-5">
          <div>
            <label htmlFor="service" className={fieldLabel}>Servei</label>
            <input id="service" type="text" value={editingEntry.service} onChange={e => setEditField('service', e.target.value)} placeholder="p.e. Correu" className={`${field} bg-white`} />
          </div>
          <div>
            <label htmlFor="entry-username" className={fieldLabel}>Usuari</label>
            <input id="entry-username" type="text" autoCapitalize="none" autoComplete="off" value={editingEntry.username} onChange={e => setEditField('username', e.target.value)} placeholder="p.e. user@example.com" className={`${field} bg-white`} />
          </div>
          <div>
            <label htmlFor="password" className={fieldLabel}>Contrasenya</label>
            <input id="password" type={showPassword ? 'text' : 'password'} autoCapitalize="none" autoCorrect="off" spellCheck={false} autoComplete="new-password" value={editingEntry.password} onChange={e => setEditField('password', e.target.value)} placeholder="••••••••" className={`${field} bg-white`} />
            <div className="flex gap-2.5 mt-2.5">
              <button type="button" onClick={() => setShowPassword(!showPassword)} className={`${softButton} flex-1`}>{showPassword ? 'Amaga' : 'Mostra'}</button>
              <button type="button" onClick={handleGeneratePassword} className={`${softButton} flex-1`}>Generar</button>
            </div>
          </div>
          <div>
            <label htmlFor="notes" className={fieldLabel}>Notes (opcional)</label>
            <textarea id="notes" value={editingEntry.notes} onChange={e => setEditField('notes', e.target.value)} placeholder="El que vulguis recordar" rows={3} className={`${field} h-auto py-3.5 bg-white resize-none`} />
          </div>
          <button type="submit" disabled={isSaving} className={`${primaryButton} w-full h-[60px] text-lg`}>
            {isSaving ? 'Guardant...' : 'Guardar'}
          </button>
        </form>

        {editingEntry.id && (
          <button onClick={() => setEntryToDelete(editingEntry.id!)} disabled={isSaving} className="block mx-auto mt-4 min-h-12 px-4 rounded-2xl text-base font-semibold text-[#B3261E] hover:bg-[#FCE8E6] transition-colors disabled:opacity-50">
            Eliminar aquesta clau
          </button>
        )}
      </div>
      {deleteDialog}
    </main>
  )
}
