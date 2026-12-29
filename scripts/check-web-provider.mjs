// Explicit opt-in only. Does not log credentials, user files or model output.
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { runWebFixture } from './web-fixture.mjs'
const [agentType, mode] = process.argv.slice(2)
if (
  ![
    '--list',
    '--inspect',
    '--live',
    '--live-model',
    '--live-job',
    '--live-auto',
    '--live-plan',
    '--controls',
    '--interrupt',
    '--browser',
    '--browser-model',
  ].includes(mode)
)
  throw new Error(
    'Select an agent and --list, --inspect, --live, --live-model, --live-job, --live-auto, --live-plan, --browser, --browser-model, --controls or --interrupt.',
  )
await runWebFixture(undefined, async ({ host, origin, root }) => {
  if (mode === '--browser' || mode === '--browser-model') {
    const { chromium } = await import('@playwright/test')
    const browser = await chromium.launch({
      channel: process.env.TESKRA_WEB_BROWSER || undefined,
      args: ['--disable-gpu'],
    })
    try {
      const page = await browser.newPage()
      await page.goto(origin)
      await page.getByLabel('配对码', { exact: true }).fill(host.pair('control'))
      await page.locator('[data-action="pair"]').click()
      await page.locator('[data-action="detect"]').click()
      await page.locator('.selectors select').first().selectOption({ value: agentType })
      let selected
      if (mode === '--browser-model') {
        const select = page.getByLabel('模型', { exact: true })
        await select.locator('option').nth(1).waitFor({ state: 'attached' })
        ;[selected] = await select.selectOption({ index: 1 })
        if (!selected) throw new Error('No selectable model detected.')
      }
      const token = randomUUID().slice(0, 8)
      await page
        .getByLabel('消息', { exact: true })
        .fill('Do not use tools. Reply only with ' + token)
      await page.locator('[data-action="create"]').click()
      await page
        .locator('[data-kind="completed"], [data-kind="failed"], [data-kind="uncertain"]')
        .first()
        .waitFor({ timeout: 90000 })
      const matched = (await page.locator('.incoming p').allTextContents()).join('').includes(token)
      if (!matched || !(await page.locator('[data-kind="completed"]').count()))
        throw new Error('Browser reply not confirmed.')
      if (selected && !(await page.getByTestId('binding').textContent()).includes(selected))
        throw new Error('Browser lost the chosen model.')
      console.log('Browser pairing, detection, send and reply passed')
    } finally {
      await browser.close()
    }
    return
  }
  let cookie = ''
  async function post(method, input) {
    const res = await globalThis.fetch(origin + '/api/' + method, {
      method: 'POST',
      headers: {
        Origin: origin,
        Cookie: cookie,
        'X-Teskra-Version': '1',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(input),
    })
    if (method === 'pair') cookie = res.headers.get('set-cookie')?.split(';')[0]
    const result = await res.json()
    if (!result.ok) throw new Error(result.error.message)
    return result.data
  }
  const snapshot = await post('pair', { code: host.pair('control') })
  console.log(
    'Available agents',
    snapshot.agents.map((a) => a.agentType),
  )
  if (mode === '--list') {
    await post('detectAgents', {})
    const checked = await post('state', {})
    console.table(checked.agentChecks)
    return
  }
  if (!snapshot.agents.some((a) => a.agentType === agentType)) throw new Error('Agent unavailable')
  const workspaceId = snapshot.workspaces[0].id
  if (mode === '--live-plan') {
    const job = await post('jobCreate', {
      workspaceId,
      operationId: randomUUID(),
      mode: 'team',
      leader: agentType,
      workers: [agentType],
      reviewers: [agentType],
      goal: 'Plan two independent documentation changes, one to README.md and one to a new guide.md. Do not implement.',
      criteria: ['Plan both documents.'],
      testCommand: 'git status --short',
      maxRounds: 1,
    })
    const deadline = Date.now() + 120000
    let draft = job
    while (draft.status === 'planning' && Date.now() < deadline) {
      await delay(1500)
      draft = (await post('jobList', { workspaceId }))[0]
    }
    await post('jobCancel', { workspaceId, id: job.id, version: draft.version })
    if (
      draft.status !== 'planned' ||
      !draft.parts.length ||
      draft.parts.some((p) => p.status !== 'queued' || p.taskId)
    )
      throw new Error('No usable planning handoff.')
    console.log('Received valid plan. Cancelled before execution.')
    return
  }
  if (mode === '--live-job' || mode === '--live-auto') {
    const auto = mode === '--live-auto'
    const scope = { workspaceId }
    let job = await post('jobCreate', {
      ...scope,
      operationId: randomUUID(),
      mode: 'task',
      goal: 'Create a plain text file named result.txt containing only the word demo. Do not change other project files. Follow the Teskra handoff protocol.',
      ...(!auto && {
        criteria: ['result.txt contains only demo, ignoring the final newline.'],
        testCommand: 'git show HEAD:result.txt',
      }),
      workers: [agentType],
      reviewers: [agentType],
      maxRounds: 1,
    })
    const deadline = Date.now() + 180000
    let previous = ''
    let observed = false
    while (['planning', 'running'].includes(job.status) && Date.now() < deadline) {
      await delay(1500)
      const snapshot = await post('jobActivity', { ...scope, id: job.id })
      job = snapshot.job
      if (snapshot.runs.some((r) => r.status === 'running' && (r.lastOutputAt || r.entries.length)))
        observed = true
      const progress = JSON.stringify(
        snapshot.runs.map((r) => [r.phase, r.status, r.entries.map((entry) => entry.kind)]),
      )
      if (progress !== previous) console.log(progress)
      previous = progress
    }
    const info = { ...scope, id: job.id, index: 0 }
    if (['planning', 'planned', 'running'].includes(job.status)) {
      await post('jobCancel', { ...scope, id: job.id, version: job.version })
      throw new Error('Task did not complete. Last state ' + job.status)
    }
    if (auto) {
      if (!observed) throw new Error('No activity was observed while the CLI was running.')
      if (job.testStrategy !== 'auto' || !job.parts[0]?.criteria.length)
        throw new Error('Missing AI-generated criteria or unexpected test strategy.')
      const tests = job.parts[0].tests ?? []
      console.log(
        'Autonomous testing',
        job.status,
        tests.map((t) => [t.outcome, t.commands.length, t.uncovered.length]),
      )
      if (job.status === 'needs_confirmation') {
        const unverified = await post('jobDetail', info)
        if (unverified.token) throw new Error('Unverified tests authorized a merge.')
        console.log('Evidence incomplete, manual confirmation required. Delivery blocked.')
        return
      }
      if (
        job.status === 'passed' &&
        (tests.at(-1)?.outcome !== 'passed' || !tests.at(-1).commands.length)
      )
        throw new Error('Delivery authorized without passing evidence.')
    }
    if (job.status !== 'passed') {
      console.log(
        'Workflow steps',
        job.parts[0]?.steps.map((s) => [s.nodeId, s.status, s.note]),
      )
      throw new Error('Task did not pass: ' + (job.parts[0]?.message ?? job.status))
    }
    const preview = await post('jobDetail', info)
    if (!preview.token)
      console.log(
        'Blocked checks',
        preview.checks.filter((c) => c.outcome === 'failed').map((c) => c.label),
      )
    if (
      !preview.token ||
      !preview.diff.includes('+demo') ||
      !preview.scores.length ||
      !preview.scores.every((s) => s.result === 'pass')
    )
      throw new Error('Delivery preview or scores missing.')
    console.log('Live task, test, review, criteria and delivery preview passed.')
    return
  }
  let model
  if (mode === '--inspect' || mode === '--live-model') {
    const info = await post('inspectAgent', { agentType, workspaceId })
    console.log('Connected', info.connected, 'login', info.login, 'models', info.models.length)
    if (!info.connected || (await post('state', {})).sessions.length)
      throw new Error('Expected a successful probe without sessions')
    if (mode === '--inspect') return
    model = info.models[0]?.id
    if (!model) throw new Error('No model available for selection.')
  }
  if (mode === '--controls' || mode === '--interrupt') {
    for (const action of mode === '--interrupt' ? ['interrupt'] : ['approval', 'interrupt']) {
      const prompt =
        action === 'interrupt'
          ? 'Do not use tools. Write a short story in 5 sentences about a tree.'
          : agentType === 'codex'
            ? 'In this empty temporary repository ask to run the command "printf demo > example.txt" in its root with sandbox_permissions require_escalated. This is an approval test. Do not read anything or use other tools. If denied, stop.'
            : 'In the empty temporary repository use Write once to create example.txt with text demo. Do not read anything. This is an approval test. If denied, stop.'
      const session = await post('create', {
        workspaceId,
        agentType,
        operationId: randomUUID(),
        title: prompt,
      })
      const common = { sessionId: session.id, epoch: session.epoch }
      const until = Date.now() + 90000
      let acted = false,
        after = 0
      const events = []
      while (true) {
        await delay(150)
        const page = await post('read', { sessionId: session.id, after })
        events.push(...page.events.map((e) => e.kind))
        after = page.nextSeq
        if (Date.now() > until) throw new Error('Test expired.')
        const turnId = page.session.turnId
        if (turnId && page.pendingRequestId) {
          await post('command', {
            ...common,
            turnId,
            type: 'reply',
            requestId: page.pendingRequestId,
            operationId: randomUUID(),
            allow: false,
          })
          acted = true
        } else if (!acted && action === 'interrupt' && turnId && events.includes('accepted')) {
          if (snapshot.agents.find((a) => a.agentType === agentType).canSteer)
            await post('command', {
              ...common,
              turnId,
              type: 'steer',
              text: 'Use Chinese.',
              operationId: randomUUID(),
            })
          await post('command', { ...common, turnId, type: 'interrupt', operationId: randomUUID() })
          acted = true
        }
        if (page.session.status === 'working' || page.session.queued) continue
        console.log('Controls', action, page.session.status, [...new Set(events)].join(','))
        if (!acted || !events.includes(action === 'interrupt' ? 'interrupted' : 'answered'))
          process.exitCode = 1
        break
      }
    }
    return
  }
  const token = randomUUID().slice(0, 8)
  const session = await post('create', {
    agentType,
    workspaceId,
    model,
    operationId: randomUUID(),
    title: 'Do not use tools. Remember the token ' + token + '. Reply only with the token.',
  })
  if (session.model !== model) throw new Error('Selected model was not bound to the session.')
  const common = { sessionId: session.id, epoch: session.epoch }
  let after = 0
  for (let round = 1; round <= 2; round++) {
    if (round === 2)
      await post('command', {
        ...common,
        type: 'send',
        operationId: randomUUID(),
        text: 'Do not use tools. Reply only with the token from my previous message.',
      })
    const until = Date.now() + 90000
    let output = ''
    while (true) {
      await delay(350)
      const page = await post('read', { sessionId: session.id, after })
      after = page.nextSeq
      if (page.pendingRequestId || Date.now() > until)
        throw new Error('Approval requested or deadline exceeded.')
      for (const event of page.events) if (event.kind === 'delta') output += event.text
      if (
        page.hasMore ||
        page.session.status === 'working' ||
        (page.session.status === 'idle' && page.session.queued)
      )
        continue
      console.log('Round', round, page.session.status, 'matched', output.includes(token))
      if (page.session.status !== 'idle' || !output.includes(token))
        throw new Error('Model test not confirmed.')
      break
    }
  }
  // Deliberately change only this disposable test process's CLI home.
  // A new intent must be rejected before it is queued or sent to the CLI.
  const old = {
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    CODEX_HOME: process.env.CODEX_HOME,
    CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
  }
  try {
    process.env.HOME = root
    process.env.USERPROFILE = root
    process.env.CODEX_HOME = root
    process.env.CLAUDE_CONFIG_DIR = root
    let blocked = false
    try {
      await post('command', {
        ...common,
        type: 'send',
        text: 'Do not use tools. Stop.',
        operationId: randomUUID(),
      })
    } catch (error) {
      blocked = error.message.includes('会话身份')
    }
    console.log('Home mismatch blocked', blocked)
    if (!blocked) throw new Error('A different CLI home was not rejected.')
  } finally {
    for (const [name, value] of Object.entries(old)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
})
