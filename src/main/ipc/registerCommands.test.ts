import path from 'node:path'
import { describe, it, expect, vi, type Mock } from 'vitest'
import { IpcRouter } from './IpcRouter'
import { registerCommands, normalizeTarget } from './registerCommands'
import type { Tunnel, BinaryStatus, AppState, BackupInfo, UpdateState } from '@shared/schemas'
import { defaultAppState } from '@shared/schemas'
import { AppErrorException } from '@shared/result'
import type { TunnelRegistry } from '../tunnels/TunnelRegistry'
import type { BinaryManager } from '../binary/BinaryManager'
import type { SettingsStore } from '../settings/SettingsStore'
import type { ProcessSupervisor } from '../process/ProcessSupervisor'
import type { LocalConfigStore } from '../config/LocalConfigStore'
import type { ISecretStore } from '../security/SecretStore'
import type { ICloudflareApi } from '../api/CloudflareApi'
import type { UpdateManager } from '../update/UpdateManager'

describe('registerCommands', () => {
  const sampleTunnel: Tunnel = {
    id: '123e4567-e89b-12d3-a456-426614174000',
    name: 'tunnel-1',
    kind: 'quick',
    runMode: 'app',
    autoStart: false,
    quick: { target: 'http://localhost:8080' }
  }

  const sampleLocalTunnel: Tunnel = {
    id: '123e4567-e89b-12d3-a456-426614174002',
    name: 'local-tunnel',
    kind: 'local',
    cfTunnelId: 'cf-tunnel-local-1',
    runMode: 'app',
    autoStart: false,
    local: { configPath: '/path/to/config.yml' }
  }

  const sampleRemoteTunnel: Tunnel = {
    id: '123e4567-e89b-12d3-a456-426614174003',
    name: 'remote-tunnel',
    kind: 'remote',
    cfTunnelId: 'cf-remote-1',
    runMode: 'app',
    autoStart: false
  }

  const sampleBinaryStatus: BinaryStatus = {
    found: true,
    path: 'C:\\bin\\cloudflared.exe',
    source: 'override',
    version: '2026.10.0',
    overrideInvalid: false
  }

  const sampleState: AppState = {
    ...defaultAppState(),
    account: { accountId: 'acc-1', accountName: 'My Account' },
    tunnels: [sampleTunnel, sampleRemoteTunnel],
    recentQuickTargets: ['http://localhost:3000']
  }

  interface SetupResult {
    router: IpcRouter
    mockRegistry: Partial<TunnelRegistry>
    mockBinaryManager: Partial<BinaryManager>
    mockStore: Partial<SettingsStore>
    mockSupervisor: Partial<ProcessSupervisor>
    mockLocalConfigStore: Partial<LocalConfigStore>
    mockSecretStore: Partial<ISecretStore>
    mockCloudflareApi: Partial<ICloudflareApi>
    mockServiceManager: Record<string, ReturnType<typeof vi.fn>>
    mockImportService: Record<string, ReturnType<typeof vi.fn>>
    setLoginSettings: ReturnType<typeof vi.fn>
    applyTheme: ReturnType<typeof vi.fn>
    onDownloadProgress: ReturnType<typeof vi.fn>
    quitApp: ReturnType<typeof vi.fn>
  }

  function setup(customMocks?: {
    secretStore?: Partial<ISecretStore>
    cloudflareApi?: Partial<ICloudflareApi>
    initialState?: Partial<AppState>
    updateManager?: Pick<UpdateManager, 'getState' | 'check' | 'install'>
  }): SetupResult {
    const router = new IpcRouter()
    let currentState: AppState = {
      ...JSON.parse(JSON.stringify(sampleState)),
      ...customMocks?.initialState
    }

    const mockRegistry: Partial<TunnelRegistry> = {
      list: vi.fn(() => [sampleTunnel]),
      get: vi.fn((id: string) => {
        const found = [sampleTunnel, sampleLocalTunnel, sampleRemoteTunnel].find((t) => t.id === id)
        if (!found) throw new Error(`Tunnel not found: ${id}`)
        return found
      }),
      add: vi.fn(async (input: Omit<Tunnel, 'id'>) => {
        return { ...input, id: 'new-id' } as Tunnel
      }),
      update: vi.fn(async (id: string, patch: Partial<Tunnel>) => {
        return { ...sampleTunnel, ...patch, id } as Tunnel
      }),
      remove: vi.fn(async () => {})
    }

    const mockBinaryManager: Partial<BinaryManager> = {
      status: vi.fn(async () => sampleBinaryStatus),
      checkUpdate: vi.fn(async () => ({
        version: '2026.10.1',
        releaseUrl: 'https://github.com/releases/2026.10.1',
        publishedAt: '2026-10-14T00:00:00Z',
        downloadUrl: 'https://github.com/download/cloudflared-windows-amd64.exe',
        sha256: '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
        hasChecksum: true,
        isUpdateAvailable: true
      })),
      download: vi.fn(async () => 'C:\\AppData\\cloudflared.exe')
    }

    const mockStore: Partial<SettingsStore> = {
      get: vi.fn(() => JSON.parse(JSON.stringify(currentState))),
      update: vi.fn(async (mutator) => {
        const draft = JSON.parse(JSON.stringify(currentState))
        const res = await mutator(draft)
        currentState = res ?? draft
        return currentState
      })
    }

    const mockSupervisor: Partial<ProcessSupervisor> = {
      start: vi.fn(async () => {}),
      stop: vi.fn(async () => {}),
      getStatus: vi.fn(() => ({ state: 'connected' as const, connections: 1 })),
      getLogs: vi.fn(() => ['line 1', 'line 2'])
    }

    const sampleBackup: BackupInfo = {
      fileName: 'config.bak-1.yml',
      timestamp: 123456789,
      path: '/path/backups/config.bak-1.yml',
      size: 512
    }

    const mockLocalConfigStore: Partial<LocalConfigStore> = {
      getConfigDir: vi.fn(() => '/path/to'),
      scanConfigs: vi.fn(async () => [sampleLocalTunnel]),
      readConfig: vi.fn(async () => ({
        rawYaml: 'tunnel: 123',
        ingress: [{ service: 'http_status:404' }]
      })),
      saveConfig: vi.fn(async () => {}),
      validateYaml: vi.fn(async () => ({ valid: true })),
      listBackups: vi.fn(async () => [sampleBackup]),
      restoreBackup: vi.fn(async () => {}),
      deleteTunnelViaCli: vi.fn(async () => {}),
      deleteLocalFiles: vi.fn(async () => ['removed']),
      checkCert: vi.fn(async () => ({ hasCert: true, certPath: '/path/cert.pem' })),
      login: vi.fn(async () => {}),
      createTunnel: vi.fn(async (name) => ({
        id: 'new-id',
        name,
        kind: 'local' as const,
        cfTunnelId: 'cf-new-1',
        runMode: 'app' as const,
        autoStart: false,
        local: { configPath: `/path/${name}.yml` }
      }))
    }

    const mockSecretStore: Partial<ISecretStore> = {
      hasToken: vi.fn(async () => true),
      getToken: vi.fn(async () => 'mock-token'),
      setToken: vi.fn(async () => {}),
      clearToken: vi.fn(async () => {}),
      ...customMocks?.secretStore
    }

    const mockCloudflareApi: Partial<ICloudflareApi> = {
      verifyToken: vi.fn(async () => ({ valid: true, id: 'token-id' })),
      listAccounts: vi.fn(async () => [{ id: 'acc-1', name: 'My Account', type: 'standard' }]),
      listZones: vi.fn(async () => [{ id: 'zone-1', name: 'example.com', status: 'active' }]),
      listTunnels: vi.fn(async () => []),
      createTunnel: vi.fn(async (_tok, _acc, name) => ({
        id: 'cf-created-1',
        name,
        credentialsFile: ''
      })),
      getTunnelToken: vi.fn(async () => 'mock-run-token'),
      deleteTunnel: vi.fn(async () => {}),
      getConfiguration: vi.fn(async () => ({
        ingress: [
          { hostname: 'app.example.com', service: 'http://localhost:3000' },
          { service: 'http_status:404' }
        ]
      })),
      putConfiguration: vi.fn(async () => {}),
      listDnsRecords: vi.fn(async () => [
        {
          id: 'rec-1',
          name: 'app.example.com',
          type: 'CNAME',
          content: 'cf-remote-1.cfargotunnel.com',
          proxied: true
        }
      ]),
      createDnsCname: vi.fn(async () => ({ id: 'rec-new' })),
      deleteDnsRecord: vi.fn(async () => {}),
      ...customMocks?.cloudflareApi
    }

    const mockServiceManager = {
      listServices: vi.fn(async () => [
        {
          serviceName: 'cftunnel-prod',
          displayName: 'Cloudflare Tunnel (Prod)',
          state: 'running' as const,
          kind: 'remote' as const,
          cfTunnelId: 'cf-remote-1'
        }
      ]),
      startService: vi.fn(async () => {}),
      stopService: vi.fn(async () => {}),
      restartService: vi.fn(async () => {}),
      installRemote: vi.fn(async () => 'cftunnel-installed-remote'),
      installLocal: vi.fn(async () => 'cftunnel-installed-local'),
      uninstall: vi.fn(async () => {}),
      adopt: vi.fn(async () => {})
    }

    const mockImportService = {
      run: vi.fn(async () => [sampleTunnel, sampleRemoteTunnel])
    }

    const quitApp = vi.fn()
    const setLoginSettings = vi.fn()
    const applyTheme = vi.fn()
    const onDownloadProgress = vi.fn()

    registerCommands(router, {
      registry: mockRegistry as TunnelRegistry,
      binaryManager: mockBinaryManager as BinaryManager,
      store: mockStore as SettingsStore,
      supervisor: mockSupervisor as ProcessSupervisor,
      localConfigStore: mockLocalConfigStore as LocalConfigStore,
      secretStore: mockSecretStore as unknown as import('../security/SecretStore').SecretStore,
      cloudflareApi: mockCloudflareApi as unknown as import('../api/CloudflareApi').CloudflareApi,
      serviceManager:
        mockServiceManager as unknown as import('../services/ServiceManager').ServiceManager,
      importService:
        mockImportService as unknown as import('../import/ImportService').ImportService,
      appVersion: '1.2.3',
      updateManager: customMocks?.updateManager,
      quitApp,
      setLoginSettings,
      applyTheme,
      onDownloadProgress
    })

    return {
      router,
      mockRegistry,
      mockBinaryManager,
      mockStore,
      mockSupervisor,
      mockLocalConfigStore,
      mockSecretStore,
      mockCloudflareApi,
      mockServiceManager,
      mockImportService,
      setLoginSettings,
      applyTheme,
      onDownloadProgress,
      quitApp
    }
  }

  describe('normalizeTarget', () => {
    it('prepends http://localhost: to port numbers', () => {
      expect(normalizeTarget('3000')).toBe('http://localhost:3000')
      expect(normalizeTarget('  8080 ')).toBe('http://localhost:8080')
    })

    it('prepends http:// if protocol is omitted', () => {
      expect(normalizeTarget('localhost:5173')).toBe('http://localhost:5173')
      expect(normalizeTarget('127.0.0.1:4000')).toBe('http://127.0.0.1:4000')
    })

    it('keeps existing http/https protocols', () => {
      expect(normalizeTarget('http://localhost:3000')).toBe('http://localhost:3000')
      expect(normalizeTarget('https://example.com')).toBe('https://example.com')
    })
  })

  it('registers and handles tunnels.list', async () => {
    const { router, mockRegistry } = setup()
    const res = await router.dispatch('tunnels.list', undefined)
    expect(res).toEqual({ ok: true, data: [sampleTunnel] })
    expect(mockRegistry.list).toHaveBeenCalledOnce()
  })

  it('registers and handles tunnels.start and tunnels.stop', async () => {
    const { router, mockSupervisor } = setup()
    const startRes = await router.dispatch('tunnels.start', { id: sampleTunnel.id })
    expect(startRes).toEqual({ ok: true, data: undefined })
    expect(mockSupervisor.start).toHaveBeenCalledOnce()

    const stopRes = await router.dispatch('tunnels.stop', { id: sampleTunnel.id })
    expect(stopRes).toEqual({ ok: true, data: undefined })
    expect(mockSupervisor.stop).toHaveBeenCalledWith(sampleTunnel.id)
  })

  it('registers and handles tunnels.logs', async () => {
    const { router, mockSupervisor } = setup()
    const res = await router.dispatch('tunnels.logs', { id: sampleTunnel.id, limit: 10 })
    expect(res).toEqual({ ok: true, data: ['line 1', 'line 2'] })
    expect(mockSupervisor.getLogs).toHaveBeenCalledWith(sampleTunnel.id, 10)
  })

  it('registers and handles quick.start and quick.stop', async () => {
    const { router, mockRegistry, mockSupervisor, mockStore } = setup()
    const startRes = await router.dispatch('quick.start', { target: '5173' })
    expect(startRes.ok).toBe(true)
    expect(mockStore.update).toHaveBeenCalled()
    expect(mockRegistry.add).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'quick',
        quick: { target: 'http://localhost:5173' }
      })
    )
    expect(mockSupervisor.start).toHaveBeenCalled()

    const stopRes = await router.dispatch('quick.stop', { id: sampleTunnel.id })
    expect(stopRes).toEqual({ ok: true, data: undefined })
    expect(mockSupervisor.stop).toHaveBeenCalledWith(sampleTunnel.id)
    expect(mockRegistry.remove).toHaveBeenCalledWith(sampleTunnel.id)
  })

  it('registers and handles quick.recentTargets', async () => {
    const { router } = setup()
    const res = await router.dispatch('quick.recentTargets', undefined)
    expect(res).toEqual({ ok: true, data: ['http://localhost:3000'] })
  })

  it('quick.clearRecentTargets empties the saved list and keeps it empty', async () => {
    const { router } = setup()
    expect(await router.dispatch('quick.recentTargets', undefined)).toMatchObject({
      data: ['http://localhost:3000']
    })

    const cleared = await router.dispatch('quick.clearRecentTargets', undefined)
    expect(cleared).toEqual({ ok: true, data: undefined })
    expect(await router.dispatch('quick.recentTargets', undefined)).toEqual({ ok: true, data: [] })

    // clearing an already-empty list is fine, and new targets are remembered again afterwards
    expect(await router.dispatch('quick.clearRecentTargets', undefined)).toMatchObject({ ok: true })
    await router.dispatch('quick.start', { target: '5173' })
    expect(await router.dispatch('quick.recentTargets', undefined)).toEqual({
      ok: true,
      data: ['http://localhost:5173']
    })
  })

  it('registers and handles local.import', async () => {
    const { router, mockLocalConfigStore, mockRegistry } = setup()
    const res = await router.dispatch('local.import', undefined)
    expect(res.ok).toBe(true)
    expect(mockLocalConfigStore.scanConfigs).toHaveBeenCalledOnce()
    expect(mockRegistry.add).toHaveBeenCalled()
  })

  it('registers and handles local.readConfig, saveConfig, and validate', async () => {
    const { router, mockLocalConfigStore } = setup()
    const readRes = await router.dispatch('local.readConfig', {
      configPath: '/path/to/config.yml'
    })
    expect(readRes.ok).toBe(true)
    expect(mockLocalConfigStore.readConfig).toHaveBeenCalledWith(
      path.resolve('/path/to/config.yml')
    )

    const saveRes = await router.dispatch('local.saveConfig', {
      configPath: '/path/to/config.yml',
      rawYaml: 'tunnel: 123\n'
    })
    expect(saveRes.ok).toBe(true)
    expect(mockLocalConfigStore.saveConfig).toHaveBeenCalledWith(
      path.resolve('/path/to/config.yml'),
      'tunnel: 123\n'
    )

    const valRes = await router.dispatch('local.validate', {
      rawYaml: 'tunnel: 123\n'
    })
    expect(valRes.ok).toBe(true)
    expect(mockLocalConfigStore.validateYaml).toHaveBeenCalledWith('tunnel: 123\n')
  })

  it('registers and handles local.listBackups and restoreBackup', async () => {
    const { router, mockLocalConfigStore } = setup()
    const listRes = await router.dispatch('local.listBackups', {
      configPath: '/path/to/config.yml'
    })
    expect(listRes.ok).toBe(true)
    expect(mockLocalConfigStore.listBackups).toHaveBeenCalledWith(
      path.resolve('/path/to/config.yml')
    )

    const restoreRes = await router.dispatch('local.restoreBackup', {
      configPath: '/path/to/config.yml',
      backupPath: '/path/backups/config.bak-1.yml'
    })
    expect(restoreRes.ok).toBe(true)
    expect(mockLocalConfigStore.restoreBackup).toHaveBeenCalledWith(
      path.resolve('/path/to/config.yml'),
      '/path/backups/config.bak-1.yml'
    )
  })

  it('refuses local.* commands for files that are not this app’s tunnel configs', async () => {
    const { router, mockLocalConfigStore } = setup()
    for (const configPath of [
      '/etc/hosts',
      '/path/to/secret.txt',
      '/elsewhere/config.yml',
      '/path/to/../elsewhere/config.yml'
    ]) {
      const read = await router.dispatch('local.readConfig', { configPath })
      expect(read).toMatchObject({ ok: false, error: { code: 'VALIDATION' } })
      const save = await router.dispatch('local.saveConfig', { configPath, rawYaml: 'a: b\n' })
      expect(save).toMatchObject({ ok: false, error: { code: 'VALIDATION' } })
      const restore = await router.dispatch('local.restoreBackup', {
        configPath,
        backupPath: '/path/to/backups/x.bak-1.yml'
      })
      expect(restore).toMatchObject({ ok: false, error: { code: 'VALIDATION' } })
    }
    expect(mockLocalConfigStore.readConfig).not.toHaveBeenCalled()
    expect(mockLocalConfigStore.saveConfig).not.toHaveBeenCalled()
    expect(mockLocalConfigStore.restoreBackup).not.toHaveBeenCalled()
  })

  it('allows local.* for a registered tunnel config outside the default config directory', async () => {
    const { router, mockRegistry, mockLocalConfigStore } = setup()
    const elsewhere = path.resolve('/elsewhere/tunnel.yaml')
    ;(mockRegistry.list as ReturnType<typeof vi.fn>).mockReturnValue([
      { ...sampleLocalTunnel, local: { configPath: elsewhere } }
    ])
    const res = await router.dispatch('local.readConfig', { configPath: elsewhere })
    expect(res.ok).toBe(true)
    expect(mockLocalConfigStore.readConfig).toHaveBeenCalledWith(elsewhere)
  })

  it('does not start a tunnel in the app when a Windows service owns it', async () => {
    const { router, mockRegistry, mockSupervisor } = setup()

    // registry says the tunnel runs as a service
    ;(mockRegistry.get as ReturnType<typeof vi.fn>).mockReturnValueOnce({
      ...sampleLocalTunnel,
      runMode: 'service',
      serviceName: 'cftunnel-prod'
    })
    const byMode = await router.dispatch('tunnels.start', { id: sampleLocalTunnel.id })
    expect(byMode).toMatchObject({
      ok: false,
      error: { code: 'VALIDATION', message: expect.stringContaining('cftunnel-prod') }
    })

    // registry says app mode, but a service for the same Cloudflare tunnel is running
    const byLiveService = await router.dispatch('tunnels.start', { id: sampleRemoteTunnel.id })
    expect(byLiveService).toMatchObject({
      ok: false,
      error: { code: 'VALIDATION', message: expect.stringContaining('cftunnel-prod') }
    })
    expect(mockSupervisor.start).not.toHaveBeenCalled()
  })

  it('registers and handles local.checkCert, login, and create', async () => {
    const { router, mockLocalConfigStore, mockRegistry } = setup()
    const certRes = await router.dispatch('local.checkCert', undefined)
    expect(certRes.ok).toBe(true)
    expect(mockLocalConfigStore.checkCert).toHaveBeenCalledOnce()

    const loginRes = await router.dispatch('local.login', undefined)
    expect(loginRes.ok).toBe(true)
    expect(mockLocalConfigStore.login).toHaveBeenCalledOnce()

    const createRes = await router.dispatch('local.create', { name: 'my-new-tunnel' })
    expect(createRes.ok).toBe(true)
    expect(mockLocalConfigStore.createTunnel).toHaveBeenCalledWith('my-new-tunnel')
    expect(mockRegistry.add).toHaveBeenCalled()
  })

  it('registers and handles app.quit', async () => {
    const { router, quitApp } = setup()
    const res = await router.dispatch('app.quit', undefined)
    expect(res).toEqual({ ok: true, data: undefined })
    expect(quitApp).toHaveBeenCalledOnce()
  })

  it('registers and handles tunnels.rename', async () => {
    const { router, mockRegistry } = setup()
    const res = await router.dispatch('tunnels.rename', {
      id: sampleTunnel.id,
      name: 'renamed-tunnel'
    })
    expect(res.ok).toBe(true)
    if (res.ok) {
      expect((res.data as Tunnel).name).toBe('renamed-tunnel')
    }
    expect(mockRegistry.update).toHaveBeenCalledWith(sampleTunnel.id, { name: 'renamed-tunnel' })
  })

  it('registers and handles tunnels.setAutoStart', async () => {
    const { router, mockRegistry } = setup()
    const res = await router.dispatch('tunnels.setAutoStart', {
      id: sampleTunnel.id,
      autoStart: true
    })
    expect(res.ok).toBe(true)
    if (res.ok) {
      expect((res.data as Tunnel).autoStart).toBe(true)
    }
    expect(mockRegistry.update).toHaveBeenCalledWith(sampleTunnel.id, { autoStart: true })
  })

  it('registers and handles tunnels.delete', async () => {
    const { router, mockRegistry } = setup()
    const res = await router.dispatch('tunnels.delete', {
      id: sampleTunnel.id
    })
    expect(res).toEqual({ ok: true, data: undefined })
    expect(mockRegistry.remove).toHaveBeenCalledWith(sampleTunnel.id)
  })

  it('registers and handles binary.status', async () => {
    const { router, mockBinaryManager } = setup()
    const res = await router.dispatch('binary.status', undefined)
    expect(res).toEqual({ ok: true, data: sampleBinaryStatus })
    expect(mockBinaryManager.status).toHaveBeenCalledOnce()
  })

  it('registers and handles binary.setOverride', async () => {
    const { router, mockStore, mockBinaryManager } = setup()
    const res = await router.dispatch('binary.setOverride', {
      path: 'C:\\custom\\cloudflared.exe'
    })
    expect(res).toEqual({ ok: true, data: sampleBinaryStatus })
    expect(mockStore.update).toHaveBeenCalled()
    expect(mockBinaryManager.status).toHaveBeenCalledOnce()
  })

  it('registers and handles app.getSettings', async () => {
    const { router } = setup()
    const res = await router.dispatch('app.getSettings', undefined)
    expect(res).toEqual({
      ok: true,
      data: {
        startup: { launchAtLogin: false, startHidden: true },
        binary: { overridePath: undefined },
        theme: 'system',
        updates: { autoCheck: true },
        appVersion: '1.2.3'
      }
    })
  })

  it('registers and handles app.setSettings', async () => {
    const { router } = setup()
    const res = await router.dispatch('app.setSettings', {
      startup: { launchAtLogin: true }
    })
    expect(res).toEqual({
      ok: true,
      data: {
        startup: { launchAtLogin: true, startHidden: true },
        binary: { overridePath: undefined },
        theme: 'system',
        updates: { autoCheck: true },
        appVersion: '1.2.3'
      }
    })
  })

  it('app.setSettings persists updates.autoCheck', async () => {
    const { router, mockStore } = setup()
    const res = await router.dispatch('app.setSettings', { updates: { autoCheck: false } })
    expect(res).toMatchObject({ ok: true, data: { updates: { autoCheck: false } } })
    expect(mockStore.get?.().updates).toEqual({ autoCheck: false })
    const persisted = await router.dispatch('app.getSettings', undefined)
    expect(persisted).toMatchObject({ ok: true, data: { updates: { autoCheck: false } } })
  })

  it('app.setSettings saves the theme and applies it to the native window theme', async () => {
    const { router, applyTheme, setLoginSettings } = setup()
    for (const theme of ['dark', 'light', 'system'] as const) {
      const res = await router.dispatch('app.setSettings', { theme })
      expect(res).toMatchObject({ ok: true, data: { theme } })
      expect(applyTheme).toHaveBeenLastCalledWith(theme)
    }
    const persisted = await router.dispatch('app.getSettings', undefined)
    expect(persisted).toMatchObject({ ok: true, data: { theme: 'system' } })
    // theme changes must not touch the login item
    expect(setLoginSettings).not.toHaveBeenCalled()
  })

  it('app.setSettings does not touch the theme when none is sent, and rejects unknown themes', async () => {
    const { router, applyTheme } = setup()
    await router.dispatch('app.setSettings', { theme: 'dark' })
    applyTheme.mockClear()
    const res = await router.dispatch('app.setSettings', { startup: { startHidden: false } })
    expect(res).toMatchObject({ ok: true, data: { theme: 'dark' } })
    expect(applyTheme).not.toHaveBeenCalled()

    const bad = await router.dispatch('app.setSettings', { theme: 'solarized' } as never)
    expect(bad).toMatchObject({ ok: false, error: { code: 'VALIDATION' } })
    expect(applyTheme).not.toHaveBeenCalled()
  })

  describe('account commands', () => {
    it('account.status returns connected: false when no token', async () => {
      const { router } = setup({
        secretStore: {
          hasToken: vi.fn(async () => false)
        }
      })
      const res = await router.dispatch('account.status', undefined)
      expect(res).toEqual({ ok: true, data: { connected: false } })
    })

    it('account.status returns connected: true with account details', async () => {
      const { router } = setup({
        secretStore: {
          hasToken: vi.fn(async () => true)
        }
      })
      const res = await router.dispatch('account.status', undefined)
      expect(res).toEqual({
        ok: true,
        data: {
          connected: true,
          accountId: 'acc-1',
          accountName: 'My Account'
        }
      })
    })

    it('account.setToken succeeds with valid token', async () => {
      const { router, mockSecretStore, mockStore } = setup()
      const res = await router.dispatch('account.setToken', {
        token: 'valid-cf-token'
      })
      expect(res.ok).toBe(true)
      if (res.ok) {
        const data = res.data as {
          status: { connected: boolean; accountId?: string; accountName?: string }
          accounts: unknown[]
          zones: unknown[]
        }
        expect(data.status).toEqual({
          connected: true,
          accountId: 'acc-1',
          accountName: 'My Account'
        })
        expect(data.accounts).toHaveLength(1)
        expect(data.zones).toHaveLength(1)
      }
      expect(mockSecretStore.setToken).toHaveBeenCalledWith('valid-cf-token')
      expect(mockStore.update).toHaveBeenCalled()
    })

    it('account.setToken fails with UNAUTHORIZED on invalid token', async () => {
      const { router } = setup({
        cloudflareApi: {
          verifyToken: vi.fn(async () => ({ valid: false, error: 'Token is invalid' }))
        }
      })
      const res = await router.dispatch('account.setToken', { token: 'bad-token' })
      expect(res.ok).toBe(false)
      if (!res.ok) {
        expect(res.error.code).toBe('UNAUTHORIZED')
      }
    })

    it('account.setToken fails with VALIDATION if no accounts accessible', async () => {
      const { router } = setup({
        cloudflareApi: {
          verifyToken: vi.fn(async () => ({ valid: true })),
          listAccounts: vi.fn(async () => [])
        }
      })
      const res = await router.dispatch('account.setToken', { token: 'valid-token' })
      expect(res.ok).toBe(false)
      if (!res.ok) {
        expect(res.error.code).toBe('VALIDATION')
      }
    })

    it('account.setToken explains a zone-only token (no account access)', async () => {
      const { router, mockSecretStore } = setup({
        cloudflareApi: {
          listAccounts: vi.fn(async () => {
            throw new AppErrorException('UNAUTHORIZED', 'Authentication error')
          })
        }
      })
      const res = await router.dispatch('account.setToken', { token: 'zone-only-token' })
      expect(res).toMatchObject({
        ok: false,
        error: {
          code: 'UNAUTHORIZED',
          message: expect.stringContaining('Cloudflare Tunnel > Edit')
        }
      })
      expect(mockSecretStore.setToken).not.toHaveBeenCalled()
    })

    it('account.setToken rejects, and does not save, a token without the tunnel permission', async () => {
      const listTunnels = vi.fn(async () => {
        throw new AppErrorException('UNAUTHORIZED', 'Authentication error')
      })
      const { router, mockSecretStore, mockStore } = setup({ cloudflareApi: { listTunnels } })
      const res = await router.dispatch('account.setToken', { token: 'no-tunnel-permission' })
      expect(listTunnels).toHaveBeenCalledWith('no-tunnel-permission', 'acc-1')
      expect(res).toMatchObject({
        ok: false,
        error: {
          code: 'UNAUTHORIZED',
          message: expect.stringContaining('cannot manage Cloudflare Tunnels')
        }
      })
      expect(mockSecretStore.setToken).not.toHaveBeenCalled()
      expect(mockStore.update).not.toHaveBeenCalled()
    })

    it('account.setToken lets other API errors through unchanged', async () => {
      const { router } = setup({
        cloudflareApi: {
          listTunnels: vi.fn(async () => {
            throw new AppErrorException('INTERNAL', 'Cloudflare is having a bad day')
          })
        }
      })
      const res = await router.dispatch('account.setToken', { token: 't' })
      expect(res).toMatchObject({
        ok: false,
        error: { code: 'INTERNAL', message: 'Cloudflare is having a bad day' }
      })
    })

    it('account.clearToken clears token and resets store account', async () => {
      const { router, mockSecretStore, mockStore } = setup()
      const res = await router.dispatch('account.clearToken', undefined)
      expect(res).toEqual({ ok: true, data: undefined })
      expect(mockSecretStore.clearToken).toHaveBeenCalledOnce()
      expect(mockStore.update).toHaveBeenCalled()
    })

    it('account.listZones returns zones for selected account', async () => {
      const { router, mockCloudflareApi } = setup()
      const res = await router.dispatch('account.listZones', undefined)
      expect(res).toEqual({
        ok: true,
        data: [{ id: 'zone-1', name: 'example.com', status: 'active' }]
      })
      expect(mockCloudflareApi.listZones).toHaveBeenCalledWith('mock-token', 'acc-1')
    })

    it('account.tokenCreationUrl returns correct dashboard URL', async () => {
      const { router } = setup()
      const res = await router.dispatch('account.tokenCreationUrl', undefined)
      expect(res.ok).toBe(true)
      if (res.ok) {
        const data = res.data as { url: string }
        expect(data.url).toContain('dash.cloudflare.com/profile/api-tokens')
        // Cloudflare silently drops unknown keys; these three were verified in the dashboard
        expect(data.url).toContain('"key":"argotunnel","type":"edit"')
        expect(data.url).toContain('"key":"dns","type":"edit"')
        expect(data.url).toContain('"key":"zone","type":"read"')
        expect(data.url).not.toContain('account_tunnel')
      }
    })
  })

  describe('remote commands', () => {
    it('remote.create creates tunnel via api and adds to registry', async () => {
      const { router, mockCloudflareApi, mockRegistry } = setup()
      const res = await router.dispatch('remote.create', { name: 'new-remote' })
      expect(res.ok).toBe(true)
      expect(mockCloudflareApi.createTunnel).toHaveBeenCalledWith(
        'mock-token',
        'acc-1',
        'new-remote'
      )
      expect(mockRegistry.add).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'new-remote',
          kind: 'remote',
          cfTunnelId: 'cf-created-1'
        })
      )
    })

    it('remote.listHostnames returns non-404 ingress rules', async () => {
      const { router, mockCloudflareApi } = setup()
      const res = await router.dispatch('remote.listHostnames', {
        tunnelId: sampleRemoteTunnel.id
      })
      expect(res.ok).toBe(true)
      if (res.ok) {
        expect(res.data).toEqual([
          {
            hostname: 'app.example.com',
            service: 'http://localhost:3000',
            path: undefined,
            noTlsVerify: undefined
          }
        ])
      }
      expect(mockCloudflareApi.getConfiguration).toHaveBeenCalledWith(
        'mock-token',
        'acc-1',
        sampleRemoteTunnel.cfTunnelId
      )
    })

    it('remote.addHostname appends rule and creates DNS CNAME', async () => {
      const { router, mockCloudflareApi } = setup()
      const res = await router.dispatch('remote.addHostname', {
        tunnelId: sampleRemoteTunnel.id,
        zoneId: 'zone-1',
        hostname: 'blog.example.com',
        service: 'http://localhost:4000',
        noTlsVerify: true
      })
      expect(res).toEqual({ ok: true, data: undefined })
      expect(mockCloudflareApi.putConfiguration).toHaveBeenCalledWith(
        'mock-token',
        'acc-1',
        sampleRemoteTunnel.cfTunnelId,
        expect.arrayContaining([
          expect.objectContaining({
            hostname: 'blog.example.com',
            service: 'http://localhost:4000',
            originRequest: { noTLSVerify: true }
          }),
          { service: 'http_status:404' }
        ])
      )
      expect(mockCloudflareApi.createDnsCname).toHaveBeenCalledWith(
        'mock-token',
        'zone-1',
        'blog.example.com',
        `${sampleRemoteTunnel.cfTunnelId}.cfargotunnel.com`
      )
    })

    it('remote.* commands take the app tunnel id; Cloudflare tunnel id is not accepted', async () => {
      // the Hostnames dialog once sent cfTunnelId, which the registry does not know
      const { router, mockCloudflareApi } = setup()
      for (const [name, extra] of [
        ['remote.listHostnames', {}],
        [
          'remote.addHostname',
          { zoneId: 'zone-1', hostname: 'x.example.com', service: 'http://a' }
        ],
        ['remote.removeHostname', { hostname: 'x.example.com' }],
        [
          'remote.updateHostname',
          {
            hostname: 'x.example.com',
            newHostname: 'x.example.com',
            service: 'http://a',
            noTlsVerify: false
          }
        ]
      ] as const) {
        const res = await router.dispatch(name, {
          tunnelId: sampleRemoteTunnel.cfTunnelId,
          ...extra
        } as never)
        expect(res, name).toMatchObject({
          ok: false,
          error: { message: expect.stringContaining('Tunnel not found') }
        })
      }
      expect(mockCloudflareApi.putConfiguration).not.toHaveBeenCalled()
    })

    it('remote.addHostname refuses a hostname whose DNS record points elsewhere, before changing anything', async () => {
      const { router, mockCloudflareApi } = setup({
        cloudflareApi: {
          listDnsRecords: vi.fn(async () => [
            {
              id: 'rec-x',
              name: 'blog.example.com',
              type: 'CNAME',
              content: 'someone-else.example.net',
              proxied: true
            }
          ])
        }
      })
      const res = await router.dispatch('remote.addHostname', {
        tunnelId: sampleRemoteTunnel.id,
        zoneId: 'zone-1',
        hostname: 'blog.example.com',
        service: 'http://localhost:4000'
      })
      expect(res).toMatchObject({
        ok: false,
        error: { code: 'VALIDATION', message: expect.stringContaining('someone-else.example.net') }
      })
      expect(mockCloudflareApi.putConfiguration).not.toHaveBeenCalled()
      expect(mockCloudflareApi.createDnsCname).not.toHaveBeenCalled()
    })

    it('remote.addHostname reuses a DNS record that already points at this tunnel', async () => {
      const { router, mockCloudflareApi } = setup({
        cloudflareApi: {
          listDnsRecords: vi.fn(async () => [
            {
              id: 'rec-own',
              name: 'blog.example.com',
              type: 'CNAME',
              content: `${sampleRemoteTunnel.cfTunnelId}.cfargotunnel.com`,
              proxied: true
            }
          ])
        }
      })
      const res = await router.dispatch('remote.addHostname', {
        tunnelId: sampleRemoteTunnel.id,
        zoneId: 'zone-1',
        hostname: 'blog.example.com',
        service: 'http://localhost:4000'
      })
      expect(res).toEqual({ ok: true, data: undefined })
      expect(mockCloudflareApi.putConfiguration).toHaveBeenCalledOnce()
      expect(mockCloudflareApi.createDnsCname).not.toHaveBeenCalled()
    })

    it('remote.addHostname replaces an existing rule for the same hostname instead of duplicating it', async () => {
      const { router, mockCloudflareApi } = setup()
      const res = await router.dispatch('remote.addHostname', {
        tunnelId: sampleRemoteTunnel.id,
        zoneId: 'zone-1',
        hostname: 'app.example.com', // already routed by the default mock config
        service: 'http://localhost:9999'
      })
      expect(res.ok).toBe(true)
      const rules = (mockCloudflareApi.putConfiguration as ReturnType<typeof vi.fn>).mock
        .calls[0][3] as Array<{ hostname?: string; service: string }>
      expect(rules.filter((r) => r.hostname === 'app.example.com')).toEqual([
        expect.objectContaining({ service: 'http://localhost:9999' })
      ])
      expect(rules[rules.length - 1]).toEqual({ service: 'http_status:404' })
    })

    it('remote.addHostname puts the routing rules back if creating the DNS record fails', async () => {
      const original = [
        { hostname: 'app.example.com', service: 'http://localhost:3000' },
        { service: 'http_status:404' }
      ]
      const { router, mockCloudflareApi } = setup({
        cloudflareApi: {
          getConfiguration: vi.fn(async () => ({ ingress: original })),
          createDnsCname: vi.fn(async () => {
            throw new AppErrorException('INTERNAL', 'DNS is down')
          })
        }
      })
      const res = await router.dispatch('remote.addHostname', {
        tunnelId: sampleRemoteTunnel.id,
        zoneId: 'zone-1',
        hostname: 'blog.example.com',
        service: 'http://localhost:4000'
      })
      expect(res).toMatchObject({ ok: false, error: { message: 'DNS is down' } })
      const puts = (mockCloudflareApi.putConfiguration as ReturnType<typeof vi.fn>).mock.calls
      expect(puts).toHaveLength(2)
      expect(puts[1][3]).toEqual(original)
    })

    describe('remote.updateHostname', () => {
      it('remote.updateHostname: changing service and TLS only replaces the rule in place, preserves order, and makes no DNS calls', async () => {
        const initialIngress = [
          { hostname: 'first.example.com', service: 'http://localhost:1000' },
          { hostname: 'app.example.com', service: 'http://localhost:3000' },
          { hostname: 'last.example.com', service: 'http://localhost:5000' },
          { service: 'http_status:404' }
        ]
        const { router, mockCloudflareApi } = setup({
          cloudflareApi: {
            getConfiguration: vi.fn(async () => ({ ingress: initialIngress }))
          }
        })
        const res = await router.dispatch('remote.updateHostname', {
          tunnelId: sampleRemoteTunnel.id,
          hostname: 'app.example.com',
          newHostname: 'app.example.com',
          service: 'http://localhost:3001',
          noTlsVerify: true
        })
        expect(res).toEqual({ ok: true, data: undefined })
        expect(mockCloudflareApi.putConfiguration).toHaveBeenCalledWith(
          'mock-token',
          'acc-1',
          sampleRemoteTunnel.cfTunnelId,
          [
            { hostname: 'first.example.com', service: 'http://localhost:1000' },
            {
              hostname: 'app.example.com',
              service: 'http://localhost:3001',
              originRequest: { noTLSVerify: true }
            },
            { hostname: 'last.example.com', service: 'http://localhost:5000' },
            { service: 'http_status:404' }
          ]
        )
        expect(mockCloudflareApi.listDnsRecords).not.toHaveBeenCalled()
        expect(mockCloudflareApi.createDnsCname).not.toHaveBeenCalled()
        expect(mockCloudflareApi.deleteDnsRecord).not.toHaveBeenCalled()
        expect(mockCloudflareApi.listZones).not.toHaveBeenCalled()
      })

      it('remote.updateHostname: keeps other originRequest keys and removes originRequest when empty', async () => {
        const initialIngress = [
          {
            hostname: 'app.example.com',
            service: 'http://localhost:3000',
            originRequest: { httpHostHeader: 'x', noTLSVerify: true }
          },
          {
            hostname: 'other.example.com',
            service: 'http://localhost:4000',
            originRequest: { noTLSVerify: true }
          },
          { service: 'http_status:404' }
        ]
        const { router, mockCloudflareApi } = setup({
          cloudflareApi: {
            getConfiguration: vi.fn(async () => ({ ingress: initialIngress }))
          }
        })

        // Update first rule (has httpHostHeader)
        const res1 = await router.dispatch('remote.updateHostname', {
          tunnelId: sampleRemoteTunnel.id,
          hostname: 'app.example.com',
          newHostname: 'app.example.com',
          service: 'http://localhost:3000',
          noTlsVerify: false
        })
        expect(res1).toEqual({ ok: true, data: undefined })
        const putCall1 = (mockCloudflareApi.putConfiguration as ReturnType<typeof vi.fn>).mock
          .calls[0][3]
        expect(putCall1[0]).toEqual({
          hostname: 'app.example.com',
          service: 'http://localhost:3000',
          originRequest: { httpHostHeader: 'x' }
        })

        // Update second rule (has only noTLSVerify)
        const res2 = await router.dispatch('remote.updateHostname', {
          tunnelId: sampleRemoteTunnel.id,
          hostname: 'other.example.com',
          newHostname: 'other.example.com',
          service: 'http://localhost:4000',
          noTlsVerify: false
        })
        expect(res2).toEqual({ ok: true, data: undefined })
        const putCall2 = (mockCloudflareApi.putConfiguration as ReturnType<typeof vi.fn>).mock
          .calls[1][3]
        expect(putCall2[1]).toEqual({
          hostname: 'other.example.com',
          service: 'http://localhost:4000'
        })
        expect(putCall2[1].originRequest).toBeUndefined()
      })

      it('remote.updateHostname: path targeting only updates the rule matching the path or no path', async () => {
        const initialIngress = [
          { hostname: 'app.example.com', service: 'http://localhost:3000' },
          { hostname: 'app.example.com', path: '/api', service: 'http://localhost:3001' },
          { service: 'http_status:404' }
        ]
        const { router, mockCloudflareApi } = setup({
          cloudflareApi: {
            getConfiguration: vi.fn(async () => ({ ingress: initialIngress }))
          }
        })

        // Target path: '/api'
        const resApi = await router.dispatch('remote.updateHostname', {
          tunnelId: sampleRemoteTunnel.id,
          hostname: 'app.example.com',
          path: '/api',
          newHostname: 'app.example.com',
          service: 'http://localhost:9000',
          noTlsVerify: false
        })
        expect(resApi).toEqual({ ok: true, data: undefined })
        const putCall1 = (mockCloudflareApi.putConfiguration as ReturnType<typeof vi.fn>).mock
          .calls[0][3]
        expect(putCall1[0]).toEqual({
          hostname: 'app.example.com',
          service: 'http://localhost:3000'
        })
        expect(putCall1[1]).toEqual({
          hostname: 'app.example.com',
          path: '/api',
          service: 'http://localhost:9000'
        })

        // Target path: undefined (no path)
        const resNoPath = await router.dispatch('remote.updateHostname', {
          tunnelId: sampleRemoteTunnel.id,
          hostname: 'app.example.com',
          newHostname: 'app.example.com',
          service: 'http://localhost:8000',
          noTlsVerify: false
        })
        expect(resNoPath).toEqual({ ok: true, data: undefined })
        const putCall2 = (mockCloudflareApi.putConfiguration as ReturnType<typeof vi.fn>).mock
          .calls[1][3]
        expect(putCall2[0]).toEqual({
          hostname: 'app.example.com',
          service: 'http://localhost:8000'
        })
        expect(putCall2[1]).toEqual({
          hostname: 'app.example.com',
          path: '/api',
          service: 'http://localhost:3001'
        })
      })

      it('remote.updateHostname: finds a rule whose path is an empty string', async () => {
        const { router, mockCloudflareApi } = setup({
          cloudflareApi: {
            getConfiguration: vi.fn(async () => ({
              ingress: [
                { hostname: 'app.example.com', path: '', service: 'http://localhost:3000' },
                { service: 'http_status:404' }
              ]
            }))
          }
        })

        const res = await router.dispatch('remote.updateHostname', {
          tunnelId: sampleRemoteTunnel.id,
          hostname: 'app.example.com',
          path: '',
          newHostname: 'app.example.com',
          service: 'http://localhost:4000',
          noTlsVerify: false
        })

        expect(res).toEqual({ ok: true, data: undefined })
        expect(mockCloudflareApi.putConfiguration).toHaveBeenCalledWith(
          'mock-token',
          'acc-1',
          sampleRemoteTunnel.cfTunnelId,
          [
            { hostname: 'app.example.com', path: '', service: 'http://localhost:4000' },
            { service: 'http_status:404' }
          ]
        )
      })

      it('remote.updateHostname: keeps rule fields the app does not model', async () => {
        const { router, mockCloudflareApi } = setup({
          cloudflareApi: {
            getConfiguration: vi.fn(async () => ({
              ingress: [
                {
                  hostname: 'app.example.com',
                  service: 'http://localhost:3000',
                  futureField: 'keep'
                },
                { service: 'http_status:404' }
              ]
            }))
          }
        })

        await router.dispatch('remote.updateHostname', {
          tunnelId: sampleRemoteTunnel.id,
          hostname: 'app.example.com',
          newHostname: 'app.example.com',
          service: 'http://localhost:4000',
          noTlsVerify: false
        })

        expect(mockCloudflareApi.putConfiguration).toHaveBeenCalledWith(
          'mock-token',
          'acc-1',
          sampleRemoteTunnel.cfTunnelId,
          [
            { hostname: 'app.example.com', service: 'http://localhost:4000', futureField: 'keep' },
            { service: 'http_status:404' }
          ]
        )
      })

      it('remote.updateHostname: rename only deletes the old hostname record, not others the lookup returns', async () => {
        const target = `${sampleRemoteTunnel.cfTunnelId}.cfargotunnel.com`
        const { router, mockCloudflareApi } = setup({
          cloudflareApi: {
            getConfiguration: vi.fn(async () => ({
              ingress: [
                { hostname: 'app.example.com', service: 'http://localhost:3000' },
                { service: 'http_status:404' }
              ]
            })),
            listDnsRecords: vi.fn(async (_tok, _zoneId, name) =>
              name === 'app.example.com'
                ? [
                    {
                      id: 'rec-old',
                      name: 'app.example.com',
                      type: 'CNAME',
                      content: target,
                      proxied: true
                    },
                    {
                      id: 'rec-other',
                      name: 'other.example.com',
                      type: 'CNAME',
                      content: target,
                      proxied: true
                    }
                  ]
                : []
            ),
            listZones: vi.fn(async () => [{ id: 'zone-1', name: 'example.com', status: 'active' }])
          }
        })

        const res = await router.dispatch('remote.updateHostname', {
          tunnelId: sampleRemoteTunnel.id,
          hostname: 'app.example.com',
          newHostname: 'renamed.example.com',
          zoneId: 'zone-1',
          service: 'http://localhost:3000',
          noTlsVerify: false
        })

        expect(res).toEqual({ ok: true, data: undefined })
        expect(mockCloudflareApi.deleteDnsRecord).toHaveBeenCalledTimes(1)
        expect(mockCloudflareApi.deleteDnsRecord).toHaveBeenCalledWith(
          'mock-token',
          'zone-1',
          'rec-old'
        )
      })

      it('remote.updateHostname: rule not found returns NOT_FOUND and no putConfiguration', async () => {
        const { router, mockCloudflareApi } = setup()
        const res = await router.dispatch('remote.updateHostname', {
          tunnelId: sampleRemoteTunnel.id,
          hostname: 'missing.example.com',
          newHostname: 'missing.example.com',
          service: 'http://localhost:3000',
          noTlsVerify: false
        })
        expect(res).toMatchObject({
          ok: false,
          error: { code: 'NOT_FOUND', message: expect.stringContaining('missing.example.com') }
        })
        expect(mockCloudflareApi.putConfiguration).not.toHaveBeenCalled()
      })

      it('remote.updateHostname: rename creates CNAME for new name, deletes old CNAME, and preserves order', async () => {
        const initialIngress = [
          { hostname: 'first.example.com', service: 'http://localhost:1000' },
          { hostname: 'app.example.com', service: 'http://localhost:3000' },
          { service: 'http_status:404' }
        ]
        const { router, mockCloudflareApi } = setup({
          cloudflareApi: {
            getConfiguration: vi.fn(async () => ({ ingress: initialIngress })),
            listDnsRecords: vi.fn(async (_tok, _zoneId, name) => {
              if (name === 'app.example.com') {
                return [
                  {
                    id: 'rec-old',
                    name: 'app.example.com',
                    type: 'CNAME',
                    content: `${sampleRemoteTunnel.cfTunnelId}.cfargotunnel.com`,
                    proxied: true
                  }
                ]
              }
              return []
            }),
            listZones: vi.fn(async () => [{ id: 'zone-1', name: 'example.com', status: 'active' }])
          }
        })

        const res = await router.dispatch('remote.updateHostname', {
          tunnelId: sampleRemoteTunnel.id,
          hostname: 'app.example.com',
          newHostname: 'renamed.example.com',
          zoneId: 'zone-1',
          service: 'http://localhost:3000',
          noTlsVerify: false
        })
        expect(res).toEqual({ ok: true, data: undefined })

        expect(mockCloudflareApi.putConfiguration).toHaveBeenCalledWith(
          'mock-token',
          'acc-1',
          sampleRemoteTunnel.cfTunnelId,
          [
            { hostname: 'first.example.com', service: 'http://localhost:1000' },
            { hostname: 'renamed.example.com', service: 'http://localhost:3000' },
            { service: 'http_status:404' }
          ]
        )
        expect(mockCloudflareApi.createDnsCname).toHaveBeenCalledWith(
          'mock-token',
          'zone-1',
          'renamed.example.com',
          `${sampleRemoteTunnel.cfTunnelId}.cfargotunnel.com`
        )
        expect(mockCloudflareApi.deleteDnsRecord).toHaveBeenCalledWith(
          'mock-token',
          'zone-1',
          'rec-old'
        )
      })

      it('remote.updateHostname: rename when a record already points at this tunnel skips createDnsCname', async () => {
        const initialIngress = [
          { hostname: 'app.example.com', service: 'http://localhost:3000' },
          { service: 'http_status:404' }
        ]
        const { router, mockCloudflareApi } = setup({
          cloudflareApi: {
            getConfiguration: vi.fn(async () => ({ ingress: initialIngress })),
            listDnsRecords: vi.fn(async (_tok, _zoneId, name) => {
              if (name === 'renamed.example.com') {
                return [
                  {
                    id: 'rec-existing',
                    name: 'renamed.example.com',
                    type: 'CNAME',
                    content: `${sampleRemoteTunnel.cfTunnelId}.cfargotunnel.com`,
                    proxied: true
                  }
                ]
              }
              if (name === 'app.example.com') {
                return [
                  {
                    id: 'rec-old',
                    name: 'app.example.com',
                    type: 'CNAME',
                    content: `${sampleRemoteTunnel.cfTunnelId}.cfargotunnel.com`,
                    proxied: true
                  }
                ]
              }
              return []
            }),
            listZones: vi.fn(async () => [{ id: 'zone-1', name: 'example.com', status: 'active' }])
          }
        })

        const res = await router.dispatch('remote.updateHostname', {
          tunnelId: sampleRemoteTunnel.id,
          hostname: 'app.example.com',
          newHostname: 'renamed.example.com',
          zoneId: 'zone-1',
          service: 'http://localhost:3000',
          noTlsVerify: false
        })
        expect(res).toEqual({ ok: true, data: undefined })
        expect(mockCloudflareApi.putConfiguration).toHaveBeenCalled()
        expect(mockCloudflareApi.createDnsCname).not.toHaveBeenCalled()
        expect(mockCloudflareApi.deleteDnsRecord).toHaveBeenCalledWith(
          'mock-token',
          'zone-1',
          'rec-old'
        )
      })

      it('remote.updateHostname: rename onto a DNS record pointing elsewhere returns VALIDATION with no putConfiguration', async () => {
        const { router, mockCloudflareApi } = setup({
          cloudflareApi: {
            listDnsRecords: vi.fn(async () => [
              {
                id: 'rec-other',
                name: 'conflict.example.com',
                type: 'CNAME',
                content: 'other.cfargotunnel.com',
                proxied: true
              }
            ])
          }
        })

        const res = await router.dispatch('remote.updateHostname', {
          tunnelId: sampleRemoteTunnel.id,
          hostname: 'app.example.com',
          newHostname: 'conflict.example.com',
          zoneId: 'zone-1',
          service: 'http://localhost:3000',
          noTlsVerify: false
        })
        expect(res).toMatchObject({
          ok: false,
          error: {
            code: 'VALIDATION',
            message: expect.stringContaining('other.cfargotunnel.com')
          }
        })
        expect(mockCloudflareApi.putConfiguration).not.toHaveBeenCalled()
        expect(mockCloudflareApi.createDnsCname).not.toHaveBeenCalled()
      })

      it('remote.updateHostname: rename without zoneId returns VALIDATION with no putConfiguration', async () => {
        const { router, mockCloudflareApi } = setup()
        const res = await router.dispatch('remote.updateHostname', {
          tunnelId: sampleRemoteTunnel.id,
          hostname: 'app.example.com',
          newHostname: 'renamed.example.com',
          service: 'http://localhost:3000',
          noTlsVerify: false
        })
        expect(res).toMatchObject({
          ok: false,
          error: { code: 'VALIDATION' }
        })
        expect(mockCloudflareApi.putConfiguration).not.toHaveBeenCalled()
      })

      it('remote.updateHostname: rename onto a hostname+path another rule already uses returns VALIDATION with no putConfiguration', async () => {
        const initialIngress = [
          { hostname: 'app.example.com', path: '/api', service: 'http://localhost:3000' },
          { hostname: 'existing.example.com', path: '/api', service: 'http://localhost:4000' },
          { service: 'http_status:404' }
        ]
        const { router, mockCloudflareApi } = setup({
          cloudflareApi: {
            getConfiguration: vi.fn(async () => ({ ingress: initialIngress }))
          }
        })

        const res = await router.dispatch('remote.updateHostname', {
          tunnelId: sampleRemoteTunnel.id,
          hostname: 'app.example.com',
          path: '/api',
          newHostname: 'existing.example.com',
          zoneId: 'zone-1',
          service: 'http://localhost:3000',
          noTlsVerify: false
        })
        expect(res).toMatchObject({
          ok: false,
          error: { code: 'VALIDATION' }
        })
        expect(mockCloudflareApi.putConfiguration).not.toHaveBeenCalled()
      })

      it('remote.updateHostname: rename where createDnsCname fails puts original ingress back and returns error', async () => {
        const original = [
          { hostname: 'app.example.com', service: 'http://localhost:3000' },
          { service: 'http_status:404' }
        ]
        const { router, mockCloudflareApi } = setup({
          cloudflareApi: {
            getConfiguration: vi.fn(async () => ({ ingress: original })),
            listDnsRecords: vi.fn(async () => []),
            createDnsCname: vi.fn(async () => {
              throw new AppErrorException('INTERNAL', 'Cloudflare DNS failed')
            })
          }
        })

        const res = await router.dispatch('remote.updateHostname', {
          tunnelId: sampleRemoteTunnel.id,
          hostname: 'app.example.com',
          newHostname: 'renamed.example.com',
          zoneId: 'zone-1',
          service: 'http://localhost:3000',
          noTlsVerify: false
        })
        expect(res).toMatchObject({
          ok: false,
          error: { message: 'Cloudflare DNS failed' }
        })
        const puts = (mockCloudflareApi.putConfiguration as ReturnType<typeof vi.fn>).mock.calls
        expect(puts).toHaveLength(2)
        expect(puts[1][3]).toEqual(original)
      })

      it('remote.updateHostname: rename where another path rule still uses the old hostname does not delete old DNS record', async () => {
        const initialIngress = [
          { hostname: 'app.example.com', service: 'http://localhost:3000' },
          { hostname: 'app.example.com', path: '/api', service: 'http://localhost:3001' },
          { service: 'http_status:404' }
        ]
        const { router, mockCloudflareApi } = setup({
          cloudflareApi: {
            getConfiguration: vi.fn(async () => ({ ingress: initialIngress })),
            // the old hostname's record exists, so only the sibling-rule check can spare it
            listDnsRecords: vi.fn(async (_tok, _zoneId, name) =>
              name === 'app.example.com'
                ? [
                    {
                      id: 'rec-old',
                      name: 'app.example.com',
                      type: 'CNAME',
                      content: `${sampleRemoteTunnel.cfTunnelId}.cfargotunnel.com`,
                      proxied: true
                    }
                  ]
                : []
            ),
            listZones: vi.fn(async () => [{ id: 'zone-1', name: 'example.com', status: 'active' }])
          }
        })

        // Renaming only the '/api' rule to 'api.example.com'
        const res = await router.dispatch('remote.updateHostname', {
          tunnelId: sampleRemoteTunnel.id,
          hostname: 'app.example.com',
          path: '/api',
          newHostname: 'api.example.com',
          zoneId: 'zone-1',
          service: 'http://localhost:3001',
          noTlsVerify: false
        })
        expect(res).toEqual({ ok: true, data: undefined })
        expect(mockCloudflareApi.createDnsCname).toHaveBeenCalledWith(
          'mock-token',
          'zone-1',
          'api.example.com',
          `${sampleRemoteTunnel.cfTunnelId}.cfargotunnel.com`
        )
        expect(mockCloudflareApi.deleteDnsRecord).not.toHaveBeenCalled()
      })

      it('remote.updateHostname: rename where deleting old DNS record fails still succeeds', async () => {
        const initialIngress = [
          { hostname: 'app.example.com', service: 'http://localhost:3000' },
          { service: 'http_status:404' }
        ]
        const { router, mockCloudflareApi } = setup({
          cloudflareApi: {
            getConfiguration: vi.fn(async () => ({ ingress: initialIngress })),
            listDnsRecords: vi.fn(async (_tok, _zid, name) => {
              if (name === 'app.example.com') {
                return [
                  {
                    id: 'rec-old',
                    name: 'app.example.com',
                    type: 'CNAME',
                    content: `${sampleRemoteTunnel.cfTunnelId}.cfargotunnel.com`,
                    proxied: true
                  }
                ]
              }
              return []
            }),
            listZones: vi.fn(async () => [{ id: 'zone-1', name: 'example.com', status: 'active' }]),
            deleteDnsRecord: vi.fn(async () => {
              throw new AppErrorException('INTERNAL', 'Failed to delete record')
            })
          }
        })

        const res = await router.dispatch('remote.updateHostname', {
          tunnelId: sampleRemoteTunnel.id,
          hostname: 'app.example.com',
          newHostname: 'renamed.example.com',
          zoneId: 'zone-1',
          service: 'http://localhost:3000',
          noTlsVerify: false
        })
        expect(res).toEqual({ ok: true, data: undefined })
        expect(mockCloudflareApi.putConfiguration).toHaveBeenCalled()
        expect(mockCloudflareApi.createDnsCname).toHaveBeenCalled()
        expect(mockCloudflareApi.deleteDnsRecord).toHaveBeenCalled()
      })

      it('remote.updateHostname: rejects when tunnel is not remote', async () => {
        const { router, mockCloudflareApi } = setup()
        const res = await router.dispatch('remote.updateHostname', {
          tunnelId: sampleLocalTunnel.id,
          hostname: 'app.example.com',
          newHostname: 'app.example.com',
          service: 'http://localhost:3000',
          noTlsVerify: false
        })
        expect(res).toMatchObject({
          ok: false,
          error: { code: 'VALIDATION', message: 'Tunnel is not a remote tunnel' }
        })
        expect(mockCloudflareApi.putConfiguration).not.toHaveBeenCalled()
      })

      it('remote.updateHostname: rejects with UNAUTHORIZED when Cloudflare token is not configured', async () => {
        const { router, mockCloudflareApi } = setup({
          secretStore: { getToken: vi.fn(async () => null) }
        })
        const res = await router.dispatch('remote.updateHostname', {
          tunnelId: sampleRemoteTunnel.id,
          hostname: 'app.example.com',
          newHostname: 'app.example.com',
          service: 'http://localhost:3000',
          noTlsVerify: false
        })
        expect(res).toMatchObject({
          ok: false,
          error: { code: 'UNAUTHORIZED', message: 'Cloudflare token not configured' }
        })
        expect(mockCloudflareApi.putConfiguration).not.toHaveBeenCalled()
      })

      it('remote.updateHostname: rejects with UNAUTHORIZED when Cloudflare account is not selected', async () => {
        const { router, mockCloudflareApi } = setup({
          initialState: { account: undefined }
        })
        const res = await router.dispatch('remote.updateHostname', {
          tunnelId: sampleRemoteTunnel.id,
          hostname: 'app.example.com',
          newHostname: 'app.example.com',
          service: 'http://localhost:3000',
          noTlsVerify: false
        })
        expect(res).toMatchObject({
          ok: false,
          error: { code: 'UNAUTHORIZED', message: 'Cloudflare account not selected' }
        })
        expect(mockCloudflareApi.putConfiguration).not.toHaveBeenCalled()
      })

      it('remote.updateHostname: rejects with INTERNAL when Cloudflare integration is not configured', async () => {
        const router = new IpcRouter()
        registerCommands(router, {
          registry: {
            get: () => sampleRemoteTunnel
          } as unknown as TunnelRegistry,
          binaryManager: {} as unknown as BinaryManager,
          store: {} as unknown as SettingsStore,
          supervisor: {} as unknown as ProcessSupervisor,
          localConfigStore: {} as unknown as LocalConfigStore,
          secretStore: undefined,
          cloudflareApi: undefined,
          serviceManager: {} as unknown as import('../services/ServiceManager').ServiceManager,
          importService: {} as unknown as import('../import/ImportService').ImportService,
          appVersion: '1.2.3',
          quitApp: vi.fn(),
          setLoginSettings: vi.fn(),
          applyTheme: vi.fn(),
          onDownloadProgress: vi.fn()
        })
        const res = await router.dispatch('remote.updateHostname', {
          tunnelId: sampleRemoteTunnel.id,
          hostname: 'app.example.com',
          newHostname: 'app.example.com',
          service: 'http://localhost:3000',
          noTlsVerify: false
        })
        expect(res).toMatchObject({
          ok: false,
          error: { code: 'INTERNAL', message: 'Cloudflare integration not configured' }
        })
      })
    })

    describe.each([
      ['remote.delete', sampleRemoteTunnel],
      ['local.delete', sampleLocalTunnel]
    ] as const)('%s DNS cleanup', (command, tunnel) => {
      const input = { tunnelId: tunnel.id }
      const record = {
        id: 'planned',
        type: 'CNAME',
        name: 'app.example.com',
        content: `${tunnel.cfTunnelId}.cfargotunnel.com`,
        proxied: true
      }

      it.each([
        ['listZones', /zones.*zone.*read/i],
        ['listDnsRecords', /example\.com.*DNS.*read/i]
      ] as const)(
        'keeps the connector running if %s fails during planning',
        async (method, message) => {
          const {
            router,
            mockServiceManager,
            mockSupervisor,
            mockCloudflareApi: api,
            mockLocalConfigStore: local,
            mockRegistry
          } = setup()
          mockServiceManager.listServices.mockResolvedValue([])
          vi.mocked(api[method]!).mockRejectedValue(new AppErrorException('UNAUTHORIZED', 'Denied'))

          const result = await router.dispatch(command, input)
          expect(mockSupervisor.stop).not.toHaveBeenCalled()
          expect(api.deleteTunnel).not.toHaveBeenCalled()
          expect(api.deleteDnsRecord).not.toHaveBeenCalled()
          expect(local.deleteTunnelViaCli).not.toHaveBeenCalled()
          expect(local.deleteLocalFiles).not.toHaveBeenCalled()
          expect(mockRegistry.remove).not.toHaveBeenCalled()
          expect(result).toMatchObject({
            ok: false,
            error: { code: 'UNAUTHORIZED', message: expect.stringMatching(message) }
          })
        }
      )

      it('rechecks the planned ID, type and target after deletion', async () => {
        const { router, mockServiceManager, mockCloudflareApi: api } = setup()
        mockServiceManager.listServices.mockResolvedValue([])
        const changed = { ...record, id: 'changed' }
        const other = { ...record, id: 'other', type: 'TXT' }
        vi.mocked(api.listDnsRecords!)
          .mockResolvedValueOnce([record, changed, other])
          .mockResolvedValue([
            { ...record, id: 'replacement' },
            { ...changed, content: 'elsewhere.example.com' },
            { ...other, type: 'CNAME' }
          ])
        expect(await router.dispatch(command, input)).toEqual({ ok: true, data: undefined })
        expect(api.listDnsRecords).toHaveBeenCalledTimes(3)
        expect(api.deleteDnsRecord).not.toHaveBeenCalled()
      })

      it('retains the entry and retries only outstanding DNS in the original account', async () => {
        const {
          router,
          mockServiceManager,
          mockRegistry,
          mockSecretStore,
          mockStore,
          mockLocalConfigStore,
          mockCloudflareApi: api
        } = setup()
        mockServiceManager.listServices.mockResolvedValue([])
        const second = { ...record, id: 'second', name: 'second.example.com' }
        vi.mocked(api.listDnsRecords!).mockResolvedValue([record, second])
        const remove = vi.mocked(api.deleteDnsRecord!)
        remove.mockRejectedValueOnce(new Error('DNS unavailable'))

        expect(await router.dispatch(command, input)).toMatchObject({
          ok: false,
          error: { message: expect.stringMatching(/deleted.*DNS.*app\.example\.com.*retry/i) }
        })
        expect(remove.mock.calls.map((call) => call[2])).toEqual(['planned', 'second'])
        expect(mockRegistry.remove).not.toHaveBeenCalled()
        expect(mockLocalConfigStore.deleteLocalFiles).not.toHaveBeenCalled()

        vi.mocked(mockSecretStore.getToken!).mockResolvedValueOnce(null)
        expect(await router.dispatch(command, input)).toMatchObject({ ok: false })
        vi.mocked(mockStore.get!).mockReturnValueOnce({
          ...sampleState,
          account: { accountId: 'other', accountName: 'Other' }
        })
        expect(await router.dispatch(command, input)).toMatchObject({ ok: false })
        expect(mockLocalConfigStore.deleteTunnelViaCli).not.toHaveBeenCalled()
        expect(remove).toHaveBeenCalledTimes(2)

        expect(await router.dispatch(command, input)).toEqual({ ok: true, data: undefined })
        expect(api.deleteTunnel).toHaveBeenCalledTimes(1)
        expect(api.listZones).toHaveBeenCalledTimes(1)
        expect(api.listDnsRecords).toHaveBeenLastCalledWith('mock-token', 'zone-1', record.name)
        expect(remove.mock.calls.map((call) => call[2])).toEqual(['planned', 'second', 'planned'])
        expect(mockRegistry.remove).toHaveBeenCalledWith(tunnel.id)
      })

      it('rejects overlapping deletes of the same tunnel', async () => {
        const { router, mockServiceManager, mockCloudflareApi: api } = setup()
        mockServiceManager.listServices.mockResolvedValue([])
        const results = await Promise.all([
          router.dispatch(command, input),
          router.dispatch(command, input)
        ])
        expect(api.deleteTunnel).toHaveBeenCalledTimes(1)
        expect(results).toMatchObject([{ ok: true }, { ok: false }])
      })

      it('rechecks failed reads on retry and leaves a repointed record alone', async () => {
        const { router, mockServiceManager, mockRegistry, mockCloudflareApi: api } = setup()
        mockServiceManager.listServices.mockResolvedValue([])
        const list = vi.mocked(api.listDnsRecords!)
        list
          .mockResolvedValueOnce([record])
          .mockRejectedValueOnce(new Error('Read failed'))
          .mockResolvedValueOnce([{ ...record, content: 'new.example.com' }])
        expect(await router.dispatch(command, input)).toMatchObject({ ok: false })
        expect(mockRegistry.remove).not.toHaveBeenCalled()
        expect(await router.dispatch(command, input)).toEqual({ ok: true, data: undefined })
        expect(list.mock.invocationCallOrder[1]).toBeGreaterThan(
          vi.mocked(api.deleteTunnel!).mock.invocationCallOrder[0]
        )
        expect(list).toHaveBeenCalledTimes(3)
        expect(api.deleteTunnel).toHaveBeenCalledTimes(1)
        expect(api.deleteDnsRecord).not.toHaveBeenCalled()
      })

      it('plans DNS but writes nothing if an active connector blocks deletion', async () => {
        const { router, mockServiceManager, mockRegistry, mockCloudflareApi: api } = setup()
        mockServiceManager.listServices.mockResolvedValue([])
        vi.mocked(api.listDnsRecords!).mockResolvedValue([record])
        vi.mocked(api.deleteTunnel!).mockRejectedValue(
          new AppErrorException('INTERNAL', 'Active connector')
        )
        expect(await router.dispatch(command, input)).toMatchObject({
          ok: false,
          error: { message: 'Active connector' }
        })
        expect(api.listDnsRecords).toHaveBeenCalledBefore(vi.mocked(api.deleteTunnel!))
        expect(api.deleteDnsRecord).not.toHaveBeenCalled()
        expect(mockRegistry.remove).not.toHaveBeenCalled()
      })
    })

    describe('local.delete', () => {
      const localTunnelId = sampleLocalTunnel.id

      it.each([true, false])(
        'resumes failed file and registry cleanup (API connected %s)',
        async (connected) => {
          const {
            router,
            mockSupervisor,
            mockRegistry,
            mockLocalConfigStore: local,
            mockCloudflareApi: api
          } = setup({ secretStore: { getToken: async () => (connected ? 'mock-token' : null) } })
          vi.mocked(local.deleteLocalFiles!).mockRejectedValueOnce(new Error('File locked'))
          vi.mocked(mockRegistry.remove!).mockRejectedValueOnce(new Error('Store busy'))
          const input = { tunnelId: localTunnelId }
          for (const stage of ['files', 'registry']) {
            expect(await router.dispatch('local.delete', input)).toMatchObject({
              ok: false,
              error: { message: expect.stringMatching(new RegExp(`deleted.*${stage}.*retry`, 'i')) }
            })
          }
          expect(await router.dispatch('local.delete', input)).toEqual({
            ok: true,
            data: undefined
          })
          expect(api.deleteTunnel).toHaveBeenCalledTimes(connected ? 1 : 0)
          expect(mockSupervisor.stop).toHaveBeenCalledOnce()
          expect(local.deleteTunnelViaCli).toHaveBeenCalledTimes(connected ? 0 : 1)
          expect(local.deleteLocalFiles).toHaveBeenCalledTimes(2)
        }
      )

      it('deletes the tunnel before DNS, then local files and the list entry', async () => {
        const order: string[] = []
        const { router, mockCloudflareApi, mockLocalConfigStore, mockRegistry, mockSupervisor } =
          setup({
            cloudflareApi: {
              listDnsRecords: vi.fn(async () => [
                {
                  id: 'rec-local',
                  name: 'x.example.com',
                  type: 'CNAME',
                  content: `${sampleLocalTunnel.cfTunnelId}.cfargotunnel.com`,
                  proxied: true
                },
                {
                  id: 'rec-other',
                  name: 'y.example.com',
                  type: 'CNAME',
                  content: 'someone-else.cfargotunnel.com',
                  proxied: true
                }
              ]),
              deleteDnsRecord: vi.fn(async (_t, _z, id) => {
                order.push(`dns:${id}`)
              }),
              deleteTunnel: vi.fn(async () => {
                order.push('tunnel')
              })
            }
          })
        ;(mockLocalConfigStore.deleteLocalFiles as ReturnType<typeof vi.fn>).mockImplementation(
          async () => {
            order.push('files')
            return []
          }
        )
        ;(mockRegistry.remove as ReturnType<typeof vi.fn>).mockImplementation(async () => {
          order.push('registry')
        })

        const res = await router.dispatch('local.delete', { tunnelId: localTunnelId })

        expect(res).toEqual({ ok: true, data: undefined })
        expect(mockSupervisor.stop).toHaveBeenCalledWith(localTunnelId)
        expect(mockCloudflareApi.deleteTunnel).toHaveBeenCalledWith(
          'mock-token',
          'acc-1',
          sampleLocalTunnel.cfTunnelId
        )
        // only the record that points at this tunnel is removed
        expect(order).toEqual(['tunnel', 'dns:rec-local', 'files', 'registry'])
        expect(mockLocalConfigStore.deleteTunnelViaCli).not.toHaveBeenCalled()
      })

      it('leaves local files and the list entry alone if Cloudflare refuses the delete', async () => {
        const { router, mockLocalConfigStore, mockRegistry } = setup({
          cloudflareApi: {
            deleteTunnel: vi.fn(async () => {
              throw new AppErrorException('INTERNAL', 'Tunnel has active connections')
            })
          }
        })
        const res = await router.dispatch('local.delete', { tunnelId: localTunnelId })
        expect(res).toMatchObject({
          ok: false,
          error: { message: expect.stringContaining('active connections') }
        })
        expect(mockLocalConfigStore.deleteLocalFiles).not.toHaveBeenCalled()
        expect(mockRegistry.remove).not.toHaveBeenCalled()
      })

      it('carries on when the tunnel is already gone from Cloudflare', async () => {
        const { router, mockLocalConfigStore, mockRegistry } = setup({
          cloudflareApi: {
            deleteTunnel: vi.fn(async () => {
              throw new AppErrorException('NOT_FOUND', 'Tunnel not found')
            })
          }
        })
        const res = await router.dispatch('local.delete', { tunnelId: localTunnelId })
        expect(res).toEqual({ ok: true, data: undefined })
        expect(mockLocalConfigStore.deleteLocalFiles).toHaveBeenCalled()
        expect(mockRegistry.remove).toHaveBeenCalledWith(localTunnelId)
      })

      it('uses the cloudflared CLI when no API token is connected', async () => {
        const { router, mockCloudflareApi, mockLocalConfigStore, mockRegistry } = setup({
          secretStore: { getToken: vi.fn(async () => null) }
        })
        const res = await router.dispatch('local.delete', { tunnelId: localTunnelId })
        expect(res).toEqual({ ok: true, data: undefined })
        expect(mockLocalConfigStore.deleteTunnelViaCli).toHaveBeenCalledWith(
          sampleLocalTunnel.cfTunnelId
        )
        expect(mockCloudflareApi.deleteTunnel).not.toHaveBeenCalled()
        expect(mockRegistry.remove).toHaveBeenCalledWith(localTunnelId)
      })

      it('refuses a tunnel that a Windows service owns or is running', async () => {
        const first = setup()
        ;(first.mockRegistry.get as ReturnType<typeof vi.fn>).mockReturnValueOnce({
          ...sampleLocalTunnel,
          runMode: 'service',
          serviceName: 'cftunnel-home'
        })
        expect(
          await first.router.dispatch('local.delete', { tunnelId: localTunnelId })
        ).toMatchObject({
          ok: false,
          error: { code: 'VALIDATION', message: expect.stringContaining('cftunnel-home') }
        })

        const second = setup()
        second.mockServiceManager.listServices.mockResolvedValueOnce([
          {
            serviceName: 'Cloudflared',
            displayName: 'Cloudflared agent',
            state: 'running',
            kind: 'remote',
            cfTunnelId: sampleLocalTunnel.cfTunnelId
          }
        ])
        expect(
          await second.router.dispatch('local.delete', { tunnelId: localTunnelId })
        ).toMatchObject({
          ok: false,
          error: { code: 'VALIDATION', message: expect.stringContaining('Cloudflared') }
        })

        for (const s of [first, second]) {
          expect(s.mockCloudflareApi.deleteTunnel).not.toHaveBeenCalled()
          expect(s.mockLocalConfigStore.deleteLocalFiles).not.toHaveBeenCalled()
          expect(s.mockRegistry.remove).not.toHaveBeenCalled()
        }
      })

      it('only deletes local tunnels', async () => {
        const { router, mockCloudflareApi } = setup()
        for (const tunnelId of [sampleTunnel.id, sampleRemoteTunnel.id]) {
          expect(await router.dispatch('local.delete', { tunnelId })).toMatchObject({
            ok: false,
            error: { code: 'VALIDATION' }
          })
        }
        expect(mockCloudflareApi.deleteTunnel).not.toHaveBeenCalled()
      })
    })

    it('remote.delete refuses a tunnel that a running Windows service owns', async () => {
      const { router, mockCloudflareApi, mockRegistry } = setup()
      // default mock: a running service already has the remote tunnel's Cloudflare id
      const res = await router.dispatch('remote.delete', { tunnelId: sampleRemoteTunnel.id })
      expect(res).toMatchObject({
        ok: false,
        error: { code: 'VALIDATION', message: expect.stringContaining('cftunnel-prod') }
      })
      expect(mockCloudflareApi.deleteTunnel).not.toHaveBeenCalled()
      expect(mockRegistry.remove).not.toHaveBeenCalled()
    })

    it('remote.removeHostname removes rule and deletes DNS CNAME', async () => {
      const { router, mockCloudflareApi } = setup()
      const res = await router.dispatch('remote.removeHostname', {
        tunnelId: sampleRemoteTunnel.id,
        zoneId: 'zone-1',
        hostname: 'app.example.com'
      })
      expect(res).toEqual({ ok: true, data: undefined })
      expect(mockCloudflareApi.putConfiguration).toHaveBeenCalled()
      expect(mockCloudflareApi.deleteDnsRecord).toHaveBeenCalledWith(
        'mock-token',
        'zone-1',
        'rec-1'
      )
    })

    it('remote.delete stops running tunnel, deletes DNS records, deletes tunnel, and removes from registry', async () => {
      const { router, mockSupervisor, mockCloudflareApi, mockRegistry, mockServiceManager } =
        setup()
      mockServiceManager.listServices.mockResolvedValueOnce([])
      const res = await router.dispatch('remote.delete', {
        tunnelId: sampleRemoteTunnel.id
      })
      expect(res).toEqual({ ok: true, data: undefined })
      expect(mockSupervisor.stop).toHaveBeenCalledWith(sampleRemoteTunnel.id)
      expect(mockCloudflareApi.deleteDnsRecord).toHaveBeenCalledWith(
        'mock-token',
        'zone-1',
        'rec-1'
      )
      expect(mockCloudflareApi.deleteTunnel).toHaveBeenCalledWith(
        'mock-token',
        'acc-1',
        sampleRemoteTunnel.cfTunnelId
      )
      expect(mockRegistry.remove).toHaveBeenCalledWith(sampleRemoteTunnel.id)
    })
  })

  describe('services and refresh commands', () => {
    it('services.list returns discovered services', async () => {
      const { router, mockServiceManager } = setup()
      const res = await router.dispatch('services.list', undefined)
      expect(res).toEqual({
        ok: true,
        data: [
          expect.objectContaining({
            serviceName: 'cftunnel-prod',
            state: 'running',
            kind: 'remote'
          })
        ]
      })
      expect(mockServiceManager.listServices).toHaveBeenCalled()
    })

    it('services.start and services.stop invoke serviceManager', async () => {
      const { router, mockServiceManager } = setup()
      const resStart = await router.dispatch('services.start', { serviceName: 'cftunnel-prod' })
      expect(resStart).toEqual({ ok: true, data: undefined })
      expect(mockServiceManager.startService).toHaveBeenCalledWith('cftunnel-prod')

      const resStop = await router.dispatch('services.stop', { serviceName: 'cftunnel-prod' })
      expect(resStop).toEqual({ ok: true, data: undefined })
      expect(mockServiceManager.stopService).toHaveBeenCalledWith('cftunnel-prod')
    })

    it('services.install for remote tunnel installs service and updates runMode', async () => {
      const { router, mockServiceManager, mockRegistry } = setup()
      const res = await router.dispatch('services.install', { tunnelId: sampleRemoteTunnel.id })
      expect(res.ok).toBe(true)
      expect(mockServiceManager.installRemote).toHaveBeenCalledWith({
        tunnelName: sampleRemoteTunnel.name,
        token: 'mock-run-token',
        cfTunnelId: sampleRemoteTunnel.cfTunnelId
      })
      expect(mockRegistry.update).toHaveBeenCalledWith(sampleRemoteTunnel.id, {
        runMode: 'service',
        serviceName: 'cftunnel-installed-remote'
      })
    })

    it('services.uninstall uninstalls service and updates runMode to app', async () => {
      const { router, mockRegistry } = setup()
      const res = await router.dispatch('services.uninstall', { tunnelId: sampleRemoteTunnel.id })
      expect(res.ok).toBe(true)
      expect(mockRegistry.update).toHaveBeenCalledWith(sampleRemoteTunnel.id, {
        runMode: 'app',
        serviceName: undefined
      })
    })

    it('tunnels.refresh executes importService and returns tunnels', async () => {
      const { router, mockImportService } = setup()
      const res = await router.dispatch('tunnels.refresh', undefined)
      expect(res.ok).toBe(true)
      expect(mockImportService.run).toHaveBeenCalled()
    })

    it('binary.checkUpdate calls binaryManager.checkUpdate and returns release info', async () => {
      const { router, mockBinaryManager } = setup()
      const res = await router.dispatch('binary.checkUpdate', undefined)
      expect(res.ok).toBe(true)
      expect(mockBinaryManager.status).toHaveBeenCalled()
      expect(mockBinaryManager.checkUpdate).toHaveBeenCalled()
    })

    it('binary.download calls binaryManager.download and returns new binary status', async () => {
      const { router, mockBinaryManager } = setup()
      const res = await router.dispatch('binary.download', { confirmWithoutChecksum: true })
      expect(res.ok).toBe(true)
      expect(mockBinaryManager.download).toHaveBeenCalledWith(
        expect.objectContaining({ confirmWithoutChecksum: true })
      )
      expect(mockBinaryManager.status).toHaveBeenCalled()
    })

    it('app.setSettings calls setLoginSettings when startup settings are updated', async () => {
      const { router, setLoginSettings } = setup()
      const res = await router.dispatch('app.setSettings', {
        startup: { launchAtLogin: true, startHidden: true }
      })
      expect(res.ok).toBe(true)
      expect(setLoginSettings).toHaveBeenCalledWith({
        openAtLogin: true,
        args: ['--hidden']
      })
    })
  })

  describe('update commands', () => {
    const readyState: UpdateState = {
      currentVersion: '1.2.3',
      status: { state: 'ready', version: '1.3.0' }
    }
    const checkedState: UpdateState = {
      currentVersion: '1.2.3',
      status: { state: 'idle', checkedAt: 1000 }
    }

    function makeUpdateManager(): {
      getState: Mock<() => UpdateState>
      check: Mock<() => Promise<UpdateState>>
      install: Mock<() => void>
    } {
      return {
        getState: vi.fn<() => UpdateState>(() => readyState),
        check: vi.fn<() => Promise<UpdateState>>(async () => checkedState),
        install: vi.fn<() => void>()
      }
    }

    it('update.getState returns the manager state', async () => {
      const updateManager = makeUpdateManager()
      const { router } = setup({ updateManager })
      const res = await router.dispatch('update.getState', undefined)
      expect(res).toEqual({ ok: true, data: readyState })
    })

    it('update.check returns the result of updateManager.check', async () => {
      const updateManager = makeUpdateManager()
      const { router } = setup({ updateManager })
      const res = await router.dispatch('update.check', undefined)
      expect(res).toEqual({ ok: true, data: checkedState })
      expect(updateManager.check).toHaveBeenCalledOnce()
    })

    it('update.install calls updateManager.install once', async () => {
      const updateManager = makeUpdateManager()
      const { router } = setup({ updateManager })
      const res = await router.dispatch('update.install', undefined)
      expect(res.ok).toBe(true)
      expect(updateManager.install).toHaveBeenCalledOnce()
    })

    it('update.install surfaces a VALIDATION error thrown by the manager', async () => {
      const updateManager = makeUpdateManager()
      updateManager.install.mockImplementation(() => {
        throw new AppErrorException('VALIDATION', 'No update is ready to install.')
      })
      const { router } = setup({ updateManager })
      const res = await router.dispatch('update.install', undefined)
      expect(res.ok).toBe(false)
      if (!res.ok) expect(res.error.code).toBe('VALIDATION')
    })

    it('update.getState falls back to an idle state without an updateManager', async () => {
      const { router } = setup()
      const res = await router.dispatch('update.getState', undefined)
      expect(res).toEqual({
        ok: true,
        data: { currentVersion: '1.2.3', status: { state: 'idle' } }
      })
    })

    it('update.check falls back to an idle state without an updateManager', async () => {
      const { router } = setup()
      const res = await router.dispatch('update.check', undefined)
      expect(res).toEqual({
        ok: true,
        data: { currentVersion: '1.2.3', status: { state: 'idle' } }
      })
    })

    it('update.install rejects with VALIDATION without an updateManager', async () => {
      const { router } = setup()
      const res = await router.dispatch('update.install', undefined)
      expect(res.ok).toBe(false)
      if (!res.ok) expect(res.error.code).toBe('VALIDATION')
    })
  })
})
