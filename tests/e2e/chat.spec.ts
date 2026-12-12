import { expect, test } from '@playwright/test';
import { AiChatSchema, AiGenerateSchema, AiRegenerateSectionSchema, AiTranslateSchema, SetAiKeySchema } from '../../shared/api.js';
import { emptyLessonBody } from '../../shared/lesson.js';

test.use({ storageState: { cookies: [], origins: [] }, serviceWorkers: 'block', hasTouch: true });

test('teaching chat keeps recent replies and retries the original request', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const user = {
    id: 'd6ccb0b0-09ed-4a3d-9e93-a6d84715cfd8',
    email: 'teacher@example.test',
    aud: 'authenticated',
    role: 'authenticated',
    app_metadata: {},
    user_metadata: {},
  };
  const capabilities = { database: true, ai: true, push: false };
  const timezone = 'Asia/Kolkata';
  const workspaceId = 'fixture-workspace';

  await page.addInitScript((fixtureUser) => {
    for (const helper of ['any', 'timeout']) {
      Object.defineProperty(AbortSignal, helper, { value: undefined, configurable: true });
    }
    localStorage.setItem('sb-fixture-auth-token', JSON.stringify({
      access_token: 'synthetic',
      refresh_token: 'synthetic',
      expires_at: 2_000_000_000,
      expires_in: 3600,
      token_type: 'bearer',
      user: fixtureUser,
    }));
  }, user);

  const initialQuestion = 'Give me a fractions warm-up.';
  const longReply = 'Use blue and yellow fraction strips. '.repeat(15);
  const followUp = 'Adapt your last suggestion for Grade 5.';
  const adaptedReply = 'Ask pairs to match one half to two quarters.';
  const laterQuestion = 'Now explain the activity in Telugu.';
  const failedQuestion = 'Suggest a different activity.';
  const laterReply = 'భిన్నాలను చూపడానికి కాగితపు పట్టీలను ఉపయోగించండి.';
  const helpQuestion = 'How do I add a period to my timetable?';
  const lessonId = '1d256e83-8165-408a-8a32-3dcc17247552';
  const subjectId = 'c2b2c13c-b72f-415b-8d9b-68cc84d67e01';
  const lessonBody = emptyLessonBody('both');
  lessonBody.sections.objectives.body.en = 'Equivalent fractions have the same value.';
  const draftRequests: (typeof AiGenerateSchema._output)[] = [];
  const rewriteRequests: (typeof AiRegenerateSectionSchema._output)[] = [];
  const translateRequests: (typeof AiTranslateSchema._output)[] = [];
  const requests: (typeof AiChatSchema._output)[] = [];

  const keys = new Map([['groq', 'GROQ']]);
  let workspaceLimit: number | null = null;
  let chatOptions: 'unreachable' | 'groq-only' | 'both' = 'unreachable';
  await page.route('**/api/**', async (route) => {
    switch (new URL(route.request().url()).pathname) {
      case '/api/config':
        return route.fulfill({ json: {
          appName: 'LessonWell', timezone, capabilities, supabaseUrl: 'https://fixture.supabase.co',
          supabaseAnonKey: 'synthetic', vapidPublicKey: null,
        } });
      case '/api/me':
        return route.fulfill({ json: {
          user: { ...user, displayName: 'Fixture Teacher', preferredLanguage: 'en', onboarded: true },
          membership: { role: 'teacher', workspaceId, status: 'active' },
          workspace: { id: workspaceId, name: 'Fixture School', timezone, teaching_days: [] },
          capabilities,
        } });
      case '/api/today':
        return route.fulfill({ json: {
          date: '2026-12-07', timezone, day: null, tomorrow: null, quote: null, dueTasks: [], toPrepare: [],
        } });
      case '/api/subjects':
        return route.fulfill({ json: { subjects: [{ id: subjectId, name: 'Mathematics' }] } });
      case '/api/classes':
        return route.fulfill({ json: { classes: [] } });
      case '/api/topics':
        return route.fulfill({ json: { topics: [] } });
      case '/api/ai/quota':
        return route.fulfill({ json: {
          available: workspaceLimit === null, reason: null, provider: 'groq', model: 'fixture',
          quota: { teacherUsed: 61, teacherLimit: null, workspaceUsed: 61, workspaceLimit },
        } });
      case `/api/lessons/${lessonId}`:
        return route.fulfill({ json: {
          lesson: { id: lessonId, title: 'Equivalent fractions', subject_id: subjectId, duration_minutes: 40,
            body: lessonBody, status: 'draft', version: 0 },
        } });
      case '/api/ai/generate':
        draftRequests.push(AiGenerateSchema.parse(route.request().postDataJSON()));
        return route.fulfill({ status: 503, json: { error: { code: 'ai_unavailable' } } });
      case '/api/ai/regenerate': {
        const payload = AiRegenerateSectionSchema.parse(route.request().postDataJSON());
        rewriteRequests.push(payload);
        return route.fulfill({ json: { section: lessonBody.sections[payload.section], assumptions: [] } });
      }
      case '/api/ai/translate':
        translateRequests.push(AiTranslateSchema.parse(route.request().postDataJSON()));
        return route.fulfill({ json: { translated: 'సమాన భిన్నాలు', notes: [] } });
      case '/api/lessons':
        return route.fulfill({ json: { lessons: [] } });
      case '/api/me/ai-key': {
        const request = route.request();
        const provider = new URL(request.url()).searchParams.get('provider') ?? 'groq';
        if (request.method() === 'POST') {
          const input = SetAiKeySchema.parse(request.postDataJSON());
          const hint = input.apiKey.slice(-4);
          keys.set(input.provider, hint);
          return route.fulfill({ json: { provider: input.provider, hint, updatedAt: '2026-12-07T10:00:00Z' } });
        }
        if (request.method() === 'DELETE') {
          keys.delete(provider);
          return route.fulfill({ status: 204 });
        }
        return route.fulfill({ json: {
          configured: keys.has(provider), hint: keys.get(provider) ?? null,
          provider: keys.has(provider) ? provider : null, updatedAt: '2026-12-07T10:00:00Z',
        } });
      }
      case '/api/ai/chat/options':
        if (chatOptions === 'unreachable') {
          return route.fulfill({ status: 503, json: { error: { code: 'upstream_unavailable' } } });
        }
        return route.fulfill({ json: { providers: chatOptions === 'both' ? ['groq', 'gemini'] : ['groq'] } });
      case '/api/ai/chat': {
        const payload = AiChatSchema.parse(route.request().postDataJSON());
        requests.push(payload);
        if (requests.length === 2 || payload.question === failedQuestion) {
          return route.fulfill({
            status: 503,
            json: { error: { code: 'upstream_unavailable', message: 'Try again shortly.' } },
          });
        }
        const answer = payload.provider === 'gemini' ? 'Synthetic Gemini answer.'
          : payload.question === initialQuestion ? longReply
          : payload.question === followUp ? adaptedReply : laterReply;
        return route.fulfill({ json: { answer } });
      }
      default:
        return route.fulfill({ status: 404, json: {} });
    }
  });

  await page.goto('/');
  const launcher = page.getByRole('button', { name: 'Ask the assistant' });
  await launcher.click();
  const chat = page.getByRole('dialog', { name: 'Assistant', exact: true });
  const input = chat.getByRole('textbox', { name: 'Your question' });
  const ask = async (text: string): Promise<void> => {
    await input.fill(text);
    await input.press('Enter');
  };

  const retryOptions = chat.getByRole('button', { name: 'Retry loading AI models' });
  await expect(retryOptions).toBeVisible();
  chatOptions = 'groq-only';
  await retryOptions.click();
  await expect(chat.getByRole('button', { name: 'Google Gemini' })).toBeDisabled();
  await expect(chat.getByText(/Gemini isn’t available for this school/)).toBeVisible();
  await chat.getByRole('button', { name: 'Close', exact: true }).click();
  chatOptions = 'both';
  await launcher.click();
  await expect(chat.getByRole('button', { name: 'Groq' })).toHaveAttribute('aria-pressed', 'true');
  const modal = page.locator('#chat-panel:modal');
  await expect(modal).toHaveCount(0);
  await expect(chat.getByRole('group', { name: 'Chat model' }).getByRole('button')).toHaveCount(2);
  await ask(initialQuestion);
  await expect(chat.getByText(longReply.trim(), { exact: true })).toBeVisible();
  expect(requests[0]?.history).toEqual([]);
  expect(requests[0]?.provider).toBe('groq');

  await chat.getByRole('button', { name: 'Using LessonWell', exact: true }).click();
  await ask(helpQuestion);
  await expect(chat.getByText('Answered without using the AI')).toBeVisible();
  expect(requests).toHaveLength(1);

  await chat.getByRole('button', { name: 'Teaching', exact: true }).click();
  await ask(followUp);
  const retry = chat.getByRole('button', { name: 'Retry question' });
  await expect(retry).toBeVisible();
  const firstExchange = [
    { role: 'teacher', text: initialQuestion },
    { role: 'assistant', text: longReply.slice(0, 500).trim() },
  ];
  expect(requests[1]?.history).toEqual(firstExchange);

  await chat.getByLabel('Answer language').selectOption('both');
  await retry.click();
  await expect(chat.getByText(adaptedReply, { exact: true })).toBeVisible();
  expect(requests[2]).toEqual(requests[1]);
  await expect(chat.getByText(followUp, { exact: true })).toHaveCount(1);
  await expect(input).toBeFocused();

  await ask(failedQuestion);
  await expect(retry).toBeVisible();
  await ask(laterQuestion);
  await expect(chat.getByText(laterReply, { exact: true })).toBeVisible();
  expect(requests[4]?.style).toBe('both');
  expect(requests[4]?.idempotencyKey).not.toBe(requests[3]?.idempotencyKey);
  expect(requests[4]?.history).toEqual([
    ...firstExchange,
    { role: 'teacher', text: followUp },
    { role: 'assistant', text: adaptedReply },
  ]);

  await ask('Shorten that for the board.');
  await expect.poll(() => requests.length).toBe(6);
  expect(requests[5]?.history).toEqual([
    { role: 'teacher', text: followUp },
    { role: 'assistant', text: adaptedReply },
    { role: 'teacher', text: laterQuestion },
    { role: 'assistant', text: laterReply },
  ]);

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(modal).toBeVisible();
  await expect(modal).toHaveCSS('height', '844px');
  await expect(modal).toHaveCSS('width', '390px');
  await chat.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(chat).toHaveCount(0);
  await expect(launcher).toBeFocused();
  await launcher.press('Enter');
  await expect(chat.getByText(laterQuestion, { exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(launcher).toBeFocused();
  await launcher.press('Enter');
  const model = chat.getByRole('group', { name: 'Chat model' });
  const gemini = model.getByRole('button', { name: 'Google Gemini' });
  await expect(gemini).toBeEnabled();
  await gemini.press('Enter');
  await expect(gemini).toHaveAttribute('aria-pressed', 'true');
  await ask('Test a sample geometry exercise.');
  await expect(chat.getByText('Synthetic Gemini answer.', { exact: true })).toBeVisible();
  expect(requests[6]?.provider).toBe('gemini');
  // Switching provider does NOT start a fresh conversation -- unlike the old
  // NVIDIA trial, Gemini is a full provider with no privacy reason to keep a
  // separate thread, so it continues the same history Groq was building.
  expect(requests[6]?.history.at(-1)?.text).toBe(laterReply);

  await model.getByRole('button', { name: 'Groq' }).click();
  await ask('Continue with the previous school example.');
  await expect.poll(() => requests.length).toBe(8);
  expect(requests[7]?.provider).toBe('groq');
  expect(requests[7]?.history.at(-1)?.text).toBe('Synthetic Gemini answer.');
  expect(requests[7]?.history.some((turn) => turn.text.includes('geometry'))).toBe(true);

  await chat.getByRole('button', { name: 'Close', exact: true }).tap();
  const touchSession = await page.context().newCDPSession(page);
  const touchLauncher = async (xOffset: number, yOffset: number): Promise<void> => {
    const bounds = await launcher.boundingBox();
    if (!bounds) throw new Error('The assistant launcher is missing.');
    const x = bounds.x + bounds.width / 2;
    const y = bounds.y + bounds.height / 2;
    await touchSession.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
    await touchSession.send('Input.dispatchTouchEvent', {
      type: 'touchMove', touchPoints: [{ x: x + xOffset, y: y + yOffset }],
    });
    await touchSession.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  };
  await touchLauncher(7, 0);
  await expect(modal).toBeVisible();
  await chat.getByRole('button', { name: 'Close', exact: true }).tap();
  const beforeDrag = await launcher.boundingBox();
  await touchLauncher(-42, -28);
  await expect(chat).toHaveCount(0);
  expect((await launcher.boundingBox())?.x).toBeLessThan(beforeDrag?.x ?? 0);
  await touchSession.detach();

  await page.evaluate(() => {
    for (const method of ['showModal', 'close']) {
      Object.defineProperty(HTMLDialogElement.prototype, method, { value: undefined, configurable: true });
    }
  });
  await launcher.tap();
  await expect(chat).toHaveCSS('height', '844px');
  await expect(chat).toHaveCSS('width', '390px');
  await expect(chat).toHaveAttribute('aria-modal', 'true');
  await page.keyboard.press('Escape');
  await expect(launcher).toBeFocused();

  await page.goto('/settings');
  await expect(page.getByText(/ending GROQ/)).toBeVisible();
  await page.getByRole('button', { name: 'Remove', exact: true }).click();
  const keyInput = page.getByLabel('Your Groq API key');
  await expect(keyInput).toHaveValue('');
  await keyInput.fill('gsk_syntheticfixtureonlyGROQ2');
  await page.getByRole('button', { name: 'Save my key' }).click();
  await expect(page.getByText(/ending ROQ2/)).toBeVisible();

  const createDraft = page.getByRole('button', { name: 'Create a draft' });
  await page.goto('/assistant');
  await expect(createDraft).toBeEnabled();
  await expect(page.getByText(/AI requests left today/)).toHaveCount(0);

  const assistantPicker = page.getByRole('group', { name: 'AI model' });
  await expect(assistantPicker.getByRole('button', { name: 'Groq' })).toHaveAttribute('aria-pressed', 'true');
  await createDraft.click();
  await expect.poll(() => draftRequests[0]?.provider).toBe('groq');
  const geminiInAssistant = assistantPicker.getByRole('button', { name: 'Google Gemini' });
  await expect(geminiInAssistant).toBeEnabled();
  await geminiInAssistant.press('Enter');
  await expect(geminiInAssistant).toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('button', { name: 'Generate a Quiz' }).click();
  await createDraft.click();
  await expect.poll(() => draftRequests[1]?.provider).toBe('gemini');
  expect(draftRequests[1]?.mode).toBe('quiz');
  expect(draftRequests[1]?.idempotencyKey).not.toBe(draftRequests[0]?.idempotencyKey);

  workspaceLimit = 60;
  await page.reload();
  await expect(page.getByText(/daily AI cap has been reached/)).toBeVisible();
  await expect(createDraft).toBeDisabled();

  await page.goto(`/lessons/${lessonId}`);
  const editorPicker = page.getByRole('group', { name: 'AI model' });
  await editorPicker.getByRole('button', { name: 'Google Gemini' }).click();
  await page.getByRole('button', { name: 'Fill in Telugu' }).click();
  await expect.poll(() => translateRequests[0]?.provider).toBe('gemini');
  await expect(page.getByLabel('Learning objectives (Telugu)')).toHaveValue('సమాన భిన్నాలు');
  await page.getByRole('button', { name: 'Rewrite', exact: true }).first().click();
  await page.getByRole('button', { name: 'Rewrite this section' }).click();
  await expect.poll(() => rewriteRequests[0]?.provider).toBe('gemini');
});
