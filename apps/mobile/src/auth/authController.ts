// Adapted from mobile/frontend/src/authController.ts at bb54dbd (the PWA, since removed).
import { AuthError } from './authClient.ts'
import type { AuthClient, AuthUser, SignupInput } from './authClient.ts'

// Which account a piece of data belongs to.
export type AuthOwner = Readonly<{ userId: string; source: string; epoch: number }>

// The signed-in user plus their owner tag.
export type AuthSession = Readonly<{ user: AuthUser; owner: AuthOwner }>

// Sign-in screen states.
export type AuthStatus = 'checking' | 'signed_out' | 'signed_in' | 'service_unavailable' | 'submitting' | 'signing_out' | 'logout_failed'

// Everything the sign-in screen shows.
export type AuthState = Readonly<{ status: AuthStatus; session: AuthSession | null; error: string; notice: string }>

// Another tab/device changed the account.
export type AuthHint = 'changing' | 'changed'

// ---------- sign-in state ----------

// Sign in / sign up / sign out and the current account. Used by App.tsx and the screens.
export class AuthController {
  private client: AuthClient
  private state: AuthState = { status: 'checking', session: null, error: '', notice: '' }
  private listeners = new Set<() => void>()
  private locks = new Set<(reason: 'check' | 'revoke') => void>()
  private request?: AbortController
  private generation = 0
  private ownerEpoch = 0
  private logoutRequired = false
  private busy = false
  private checking = false
  private announce: (hint: AuthHint) => void
  private source: string
  private fresh = false
  constructor(client: AuthClient, source: string, announce: (hint: AuthHint) => void = () => {}) { this.client = client; this.source = source; this.announce = announce }

  // Forces a fresh sign-in (after an error that needs it).
  requireFresh() { this.fresh = true; this.begin('signed_out', true) }

  // Current state for React.
  getSnapshot = () => this.state

  // Lets React re-render on changes.
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener) } }

  // Runs when the account locks (sign out or check), so screens stop work. Used by Account.tsx.
  onLock = (listener: (reason: 'check' | 'revoke') => void) => { this.locks.add(listener); return () => { this.locks.delete(listener) } }

  // True while this owner is still the signed-in account. Used before saving or calling the server.
  authorized = (owner: AuthOwner) => this.state.status === 'signed_in' && this.state.session?.owner === owner

  // Updates the name after editing the profile.
  updateProfile(user: AuthUser, owner: AuthOwner) {
    if (this.authorized(owner) && user.user_id === owner.userId) this.accept(user)
  }

  // Clears the error on the sign-in screen.
  clearError() { if (this.state.status === 'signed_out') this.publish({ ...this.state, error: '', notice: '' }) }

  // Publishes a new state.
  private publish(state: AuthState) { this.state = Object.freeze(state); this.listeners.forEach(listener => listener()) }

  // Starts a new sign-in step and cancels older ones.
  private begin(status: AuthStatus, revoke = false) {
    this.checking = false
    this.request?.abort(); this.request = new AbortController(); this.generation++
    // Change authority before cleanup callbacks; late callbacks fail closed immediately.
    this.state = { status, session: revoke ? null : this.state.session, error: '', notice: '' }
    this.locks.forEach(listener => listener(revoke ? 'revoke' : 'check'))
    this.publish(this.state)
    return { generation: this.generation, signal: this.request.signal }
  }

  // Accepts the user from the server (or signs out).
  private accept(user: AuthUser | null, notice = '') {
    if (this.logoutRequired && user) {
      this.publish({ status: 'logout_failed', session: null, error: 'logout_failed', notice: '' }); return
    }
    if (!user) {
      this.logoutRequired = false
      this.locks.forEach(listener => listener('revoke'))
      this.publish({ status: 'signed_out', session: null, error: '', notice }); return
    }
    let session = this.state.session
    if (session?.user.user_id !== user.user_id) {
      this.locks.forEach(listener => listener('revoke'))
      session = Object.freeze({ user, owner: Object.freeze({ userId: user.user_id, source: this.source, epoch: ++this.ownerEpoch }) })
    } else session = Object.freeze({ user, owner: session.owner })
    this.publish({ status: 'signed_in', session, error: '', notice })
  }

  // Asks the server who is signed in (app start).
  async check() {
    if (this.busy || this.checking || this.fresh) return
    const { generation, signal } = this.begin('checking')
    this.checking = true
    try {
      const user = await this.client.me(signal)
      if (generation === this.generation) this.accept(user, this.logoutRequired && !user ? 'signed_out' : '')
    } catch (error) {
      if (generation !== this.generation) return
      this.publish({ status: this.logoutRequired ? 'logout_failed' : 'service_unavailable', session: this.state.session,
        error: error instanceof AuthError ? error.code : 'unavailable', notice: '' })
    } finally { if (generation === this.generation) this.checking = false }
  }

  // Log in or sign up from the form.
  async submit(mode: 'login' | 'signup', input: SignupInput) {
    if (this.busy || this.state.status !== 'signed_out') return
    this.busy = true
    this.fresh = false
    const { generation, signal } = this.begin('submitting', true)
    this.announce('changing')
    try {
      const user = await this.client[mode](input, signal)
      if (generation === this.generation) this.accept(user, mode === 'signup' ? 'created' : '')
    } catch (error) {
      if (generation !== this.generation) return
      if (error instanceof AuthError && error.status >= 400 && error.status < 500 && !error.uncertain) {
        this.publish({ status: 'signed_out', session: null, error: error.code, notice: '' })
      } else {
        // The POST may have committed. Never automatically repeat signup/login.
        try {
          const user = await this.client.me(signal)
          if (generation !== this.generation) return
          if (user) this.accept(user)
          else this.publish({ status: 'service_unavailable', session: null, error: 'uncertain', notice: '' })
        } catch {
          if (generation === this.generation) this.publish({ status: 'service_unavailable', session: null, error: 'uncertain', notice: '' })
        }
      }
    } finally { if (generation === this.generation) this.busy = false; this.announce('changed') }
  }

  // Cancels a running log in.
  cancelSubmit() {
    if (this.state.status !== 'submitting') return
    this.begin('service_unavailable', true); this.busy = false
    this.publish({ status: 'service_unavailable', session: null, error: 'uncertain', notice: '' })
    this.announce('changed')
  }

  // Signs out on the server and on this phone.
  async logout() {
    if (this.busy || (this.state.status !== 'signed_in' && this.state.status !== 'logout_failed')) return
    this.busy = true; this.logoutRequired = true
    const { generation, signal } = this.begin('signing_out', true)
    this.announce('changing')
    try {
      await this.client.logout(signal)
      if (generation === this.generation) this.accept(null, 'signed_out')
    } catch {
      try {
        const user = await this.client.me(signal)
        if (generation === this.generation) this.accept(user, !user ? 'signed_out' : '')
      } catch {
        if (generation === this.generation) this.publish({ status: 'logout_failed', session: null, error: 'logout_failed', notice: '' })
      }
    } finally { if (generation === this.generation) this.busy = false; this.announce('changed') }
  }

  // Reacts to a change made elsewhere.
  external(hint: AuthHint) {
    // Cookie changes in another tab invalidate even an in-flight local mutation.
    this.busy = false
    this.begin(this.logoutRequired ? 'logout_failed' : 'checking', true)
    if (hint === 'changed') void this.check()
    else this.publish({ ...this.state, status: this.logoutRequired ? 'logout_failed' : 'service_unavailable', error: 'account_changing' })
  }

  // App went to the background: re-check later.
  background() {
    if (this.fresh) { this.begin('signed_out', true); return }
    // Background always invalidates in-flight mutations and private authority.
    this.busy = false
    this.begin(this.logoutRequired ? 'logout_failed' : 'checking')
  }

  // Stops everything when the app closes.
  dispose() { this.generation++; this.request?.abort(); this.busy = false; this.checking = false; this.state = { status: 'checking', session: null, error: '', notice: '' }; this.locks.forEach(listener => listener('revoke')); this.listeners.clear() }
}
