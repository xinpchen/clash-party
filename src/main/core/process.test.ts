import type { ChildProcess } from 'child_process'
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { managerLogger } from '../utils/logger'
import { cleanupWindowsNamedPipes, ensureCoreProcessExited } from './process'

const childProcessMocks = vi.hoisted(() => ({
  execFile: vi.fn()
}))

vi.mock('child_process', () => ({
  execFile: childProcessMocks.execFile
}))

vi.mock('../utils/dirs', () => ({
  mihomoCoreDir: () => 'C:\\Program Files\\Clash Party\\resources\\sidecar'
}))

vi.mock('../utils/logger', () => ({
  managerLogger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn()
  }
}))

vi.mock('./mihomoApi', () => ({
  getAxios: vi.fn()
}))

type FakeProc = ChildProcess & {
  exitCode: number | null
  signalCode: NodeJS.Signals | null
  kill: ReturnType<typeof vi.fn>
}

function createFakeProc(state: {
  exitCode?: number | null
  signalCode?: NodeJS.Signals | null
}): FakeProc {
  return {
    pid: 12345,
    exitCode: state.exitCode ?? null,
    signalCode: state.signalCode ?? null,
    killed: false,
    kill: vi.fn(() => true)
  } as unknown as FakeProc
}

describe('ensureCoreProcessExited', () => {
  it('returns immediately when no process is tracked', async () => {
    const start = Date.now()
    await expect(ensureCoreProcessExited(null)).resolves.toBeUndefined()
    expect(Date.now() - start).toBeLessThan(400)
  })

  it('returns immediately when the process has already exited', async () => {
    const proc = createFakeProc({ exitCode: 0 })
    const start = Date.now()
    await expect(ensureCoreProcessExited(proc)).resolves.toBeUndefined()
    expect(Date.now() - start).toBeLessThan(400)
    expect(proc.kill).not.toHaveBeenCalled()
  })

  it('returns immediately when the process was terminated by a signal', async () => {
    const proc = createFakeProc({ signalCode: 'SIGINT' })
    const start = Date.now()
    await expect(ensureCoreProcessExited(proc)).resolves.toBeUndefined()
    expect(Date.now() - start).toBeLessThan(400)
    expect(proc.kill).not.toHaveBeenCalled()
  })

  it('resolves without killing once the process exits during the grace window', async () => {
    const proc = createFakeProc({ exitCode: null })
    setTimeout(() => {
      proc.exitCode = 0
    }, 120)

    await expect(ensureCoreProcessExited(proc)).resolves.toBeUndefined()
    expect(proc.kill).not.toHaveBeenCalled()
    expect(managerLogger.warn).not.toHaveBeenCalledWith(expect.stringContaining('SIGKILL'))
  })

  it('sends SIGKILL when the process is still running after the grace window', async () => {
    const proc = createFakeProc({ exitCode: null })
    proc.kill.mockImplementation(() => {
      proc.signalCode = 'SIGKILL'
      return true
    })

    await expect(ensureCoreProcessExited(proc)).resolves.toBeUndefined()
    expect(proc.kill).toHaveBeenCalledWith('SIGKILL')
    expect(managerLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining('did not exit after SIGINT')
    )
  })

  it('throws when the process survives SIGKILL', { timeout: 10_000 }, async () => {
    const proc = createFakeProc({ exitCode: null })
    proc.kill.mockImplementation(() => true)

    await expect(ensureCoreProcessExited(proc)).rejects.toThrow(/still running after SIGKILL/)
  })
})

// ---------- cleanupWindowsNamedPipes（来自上游 v2.0.5） ----------

const tasklistOutput = [
  '"MihomoTray.exe","1001","Console","1","10,000 K"',
  '"mihomo.exe","1002","Console","1","20,000 K"',
  '"mihomo.exe","1003","Console","1","20,000 K"',
  '"Mihomo-Smart.exe","1004","Console","1","20,000 K"',
  '"mihomo-helper.exe","1005","Console","1","20,000 K"',
  '"mihomo.exe","1006","Services","0","20,000 K"'
].join('\r\n')

function mockExecFile(processInfo: unknown, powershellError?: Error): void {
  childProcessMocks.execFile.mockImplementation(
    (file: string, _args: string[], _options: unknown, callback) => {
      if (file === 'tasklist') {
        callback(null, { stdout: tasklistOutput, stderr: '' })
      } else if (powershellError) {
        callback(powershellError)
      } else {
        callback(null, { stdout: JSON.stringify(processInfo), stderr: '' })
      }
    }
  )
}

describe('cleanupWindowsNamedPipes', () => {
  let killSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    vi.clearAllMocks()
    killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true)
  })

  afterEach(() => {
    killSpy.mockRestore()
  })

  function terminatedPids(): number[] {
    return killSpy.mock.calls
      .filter(([, signal]) => signal === 'SIGTERM')
      .map(([pid]) => pid as number)
  }

  it('only terminates bundled core executables', async () => {
    mockExecFile([
      { Id: 1002, Path: 'C:\\Program Files\\Clash Party\\resources\\sidecar\\mihomo.exe' },
      { Id: 1003, Path: 'D:\\tools\\mihomo\\mihomo.exe' },
      { Id: 1004, Path: 'c:\\program files\\clash party\\resources\\sidecar\\MIHOMO-SMART.EXE' },
      { Id: 1006, Path: null }
    ])

    await cleanupWindowsNamedPipes()

    expect(terminatedPids()).toEqual([1002, 1004, 1006])
    const powershellArgs = childProcessMocks.execFile.mock.calls.find(
      ([file]) => file === 'powershell'
    )?.[1]
    expect(powershellArgs?.join(' ')).toContain('Get-Process -Id 1002,1003,1004,1006')
  })

  it("leaves cores in other signed-in users' sessions alone", async () => {
    // Session 1 is this app's session, session 2 belongs to another signed-in user.
    const stdout = [
      `"Clash Party.exe","${process.pid}","Console","1","90,000 K"`,
      '"mihomo.exe","2001","Console","1","20,000 K"',
      '"mihomo.exe","2002","RDP-Tcp#0","2","20,000 K"',
      '"mihomo.exe","2003","","3","20,000 K"',
      '"mihomo.exe","2004","Services","0","20,000 K"'
    ].join('\r\n')
    childProcessMocks.execFile.mockImplementation(
      (file: string, _args: string[], _options: unknown, callback) => {
        if (file === 'tasklist') callback(null, { stdout, stderr: '' })
        // Paths of other users' processes cannot be read, which used to make them targets.
        else
          callback(null, { stdout: JSON.stringify([2001, 2004].map((Id) => ({ Id, Path: null }))) })
      }
    )

    await cleanupWindowsNamedPipes()

    expect(terminatedPids()).toEqual([2001, 2004])
    const powershellArgs = childProcessMocks.execFile.mock.calls.find(
      ([file]) => file === 'powershell'
    )?.[1]
    expect(powershellArgs?.join(' ')).toContain('Get-Process -Id 2001,2004 ')
  })

  it('skips process inspection when no core executable is running', async () => {
    childProcessMocks.execFile.mockImplementation(
      (_file: string, _args: string[], _options: unknown, callback) =>
        callback(null, { stdout: '"MihomoTray.exe","1001","Console","1","10,000 K"', stderr: '' })
    )

    await cleanupWindowsNamedPipes(true)

    expect(childProcessMocks.execFile).toHaveBeenCalledTimes(1)
    expect(terminatedPids()).toEqual([])
  })

  it('falls back to exact executable names when paths cannot be inspected', async () => {
    mockExecFile(null, new Error('powershell unavailable'))

    await cleanupWindowsNamedPipes()

    expect(terminatedPids()).toEqual([1002, 1003, 1004, 1006])
  })
})
