import { chromium } from '@playwright/test';
import { mkdir, readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';

const browser = await chromium.launch({ headless: true, ...(process.env.CHROMIUM_EXECUTABLE_PATH ? { executablePath: process.env.CHROMIUM_EXECUTABLE_PATH, args: ['--no-sandbox', '--single-process', '--no-zygote'] } : {}) });
const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, serviceWorkers: 'block', acceptDownloads: true });
const failures = [];
async function waitForSimulation() {
  await page.locator('.mc-paths-list .mc-range-row').first().waitFor({ timeout: 120000 });
}
page.on('pageerror', error => failures.push(error.message));
await mkdir('test-results/planner', { recursive: true });
try {
  const base = process.env.PLANNER_BASE_URL ?? 'http://127.0.0.1:3000';
  await page.goto(base + '/', { waitUntil: 'domcontentloaded' });
  await page.locator('.vortex-route-pills .vortex-route-pill__label').first().waitFor({ timeout: 90000 });
  const navLabels = await page.locator('.vortex-route-pills .vortex-route-pill__label').allTextContents();
  assert.deepEqual(navLabels, ['DASHBOARD', 'PLANNER', 'PLAYERS', 'MORE'], 'Exactly three primary sections and a compact secondary menu');
  assert.ok(!navLabels.includes('REVIEW'), 'Review must not appear as a navigation tab');
  await page.locator('.vortex-route-pills').getByRole('button', { name: 'MORE' }).click();
  const extraNav = page.getByRole('navigation', { name: 'Additional tools' });
  assert.deepEqual(await extraNav.locator('button span').allTextContents(), ['FIXTURES', 'LEAGUE', 'METHOD'], 'Original secondary routes remain accessible');
  await extraNav.getByRole('button', { name: 'FIXTURES' }).click();
  assert.equal(new URL(page.url()).hash, '#/fixtures', 'Secondary navigation still opens its original route');
  await page.locator('.vortex-route-pills').getByRole('button', { name: 'DASHBOARD' }).click();
  assert.equal(new URL(page.url()).hash, '#/command', 'Returning to Dashboard must preserve its existing route');
  await page.locator('.page--command .vx-hub-upper').waitFor();
  const dashboardSnapshotResponse = await page.request.get(base + '/api/vortex/snapshot');
  assert.ok(dashboardSnapshotResponse.ok());
  const { meta: dashboardMeta, teams: dashboardTeams, fixtures: dashboardFixtures } = await dashboardSnapshotResponse.json();
  const clubNames = new Map(dashboardTeams.map(team => [team.id, team.shortName]));
  const assertDashboardFixtures = async gameweek => {
    const expected = dashboardFixtures.filter(fixture => fixture.event === gameweek)
      .map(fixture => `${clubNames.get(fixture.teamH)}:${clubNames.get(fixture.teamA)}`).sort();
    const actual = await page.locator('.vx-card--fixtures .vx-match-row').evaluateAll(rows =>
      rows.map(row => Array.from(row.querySelectorAll('.vx-match-team strong'), team => team.textContent.trim()).join(':')).sort());
    assert.deepEqual(actual, expected, `Dashboard fixtures must match GW${gameweek}`);
  };
  const dashboardGwControls = page.getByRole('group', { name: 'Dashboard Gameweek' });
  assert.equal(await dashboardGwControls.getByRole('button').count(), 2);
  const dashboardResults = dashboardGwControls.getByRole('button', { name: `GW ${dashboardMeta.currentEventId} Results`, exact: true });
  const dashboardProjection = dashboardGwControls.getByRole('button', { name: `GW ${dashboardMeta.nextEventId} Projection`, exact: true });
  const modelMarketOdds = page.getByRole('region', { name: 'Model Market Odds', exact: true });
  await modelMarketOdds.waitFor();
  assert.equal(await dashboardGwControls.evaluate((controls, section) =>
    controls.closest('header').nextElementSibling === section, await modelMarketOdds.elementHandle()), true);
  await modelMarketOdds.getByText(`GW ${dashboardMeta.nextEventId}`, { exact: true }).waitFor();
  await modelMarketOdds.getByRole('columnheader', { name: 'Model xG', exact: true }).waitFor();
  await modelMarketOdds.getByRole('columnheader', { name: /Market 1X2/ }).waitFor();
  const initialModelMarket = await modelMarketOdds.innerText();
  const dashboardGoals = page.locator('.page--command:not(.page--review) .vx-card--goals');
  assert.equal(await dashboardGoals.evaluate((card, odds) =>
    odds.nextElementSibling === card, await modelMarketOdds.elementHandle()), true);
  const assertGoalOpponents = async gameweek => {
    const expected = new Map(dashboardTeams.map(team => [team.shortName, []]));
    for (const f of dashboardFixtures.filter(fixture => fixture.event === gameweek)) {
      expected.get(clubNames.get(f.teamH)).push(`${clubNames.get(f.teamA)} (H)`);
      expected.get(clubNames.get(f.teamA)).push(`${clubNames.get(f.teamH)} (A)`);
    }
    const rows = await dashboardGoals.locator('.vx-club-bar-row').evaluateAll(items => items.map(row => [
      row.querySelector('.vx-club-short').textContent,
      row.querySelector('.vx-club-opp').textContent,
    ]));
    assert.equal(rows.length, expected.size);
    for (const [club, opponents] of rows) {
      const values = expected.get(club);
      assert.deepEqual(opponents.split(', ').sort(), values.length ? values.sort() : ['BLANK']);
    }
  };
  await dashboardResults.click();
  assert.equal(await dashboardResults.getAttribute('aria-pressed'), 'true');
  assert.equal(await dashboardProjection.getAttribute('aria-pressed'), 'false');
  await page.getByRole('heading', { name: `GW ${dashboardMeta.currentEventId} Projected Goals`, exact: true }).waitFor();
  await assertDashboardFixtures(dashboardMeta.currentEventId);
  await assertGoalOpponents(dashboardMeta.currentEventId);
  const recordedGoals = new Map();
  for (const f of dashboardFixtures.filter(fixture => fixture.event === dashboardMeta.currentEventId && fixture.finished)) {
    for (const [team, score] of [[f.teamH, f.teamHScore], [f.teamA, f.teamAScore]]) {
      if (score != null) recordedGoals.set(clubNames.get(team), (recordedGoals.get(clubNames.get(team)) ?? 0) + score);
    }
  }
  const displayedGoals = await dashboardGoals.locator('.vx-club-bar-row').evaluateAll(rows =>
    rows.flatMap(row => {
      const goalScore = row.querySelector('.vx-club-scored');
      return goalScore ? [[row.querySelector('.vx-club-short').textContent, goalScore.textContent]] : [];
    }));
  assert.deepEqual(new Map(displayedGoals), new Map([...recordedGoals].map(([club, goals]) => [club, `${goals} scored`])));
  await dashboardGoals.getByRole('button', { name: 'CS%', exact: true }).click();
  assert.equal(await modelMarketOdds.innerText(), initialModelMarket);
  await dashboardProjection.click();
  assert.equal(await dashboardProjection.getAttribute('aria-pressed'), 'true');
  assert.equal(await dashboardResults.getAttribute('aria-pressed'), 'false');
  await page.getByRole('heading', { name: `GW ${dashboardMeta.nextEventId} Projected Goals`, exact: true }).waitFor();
  await assertDashboardFixtures(dashboardMeta.nextEventId);
  await assertGoalOpponents(dashboardMeta.nextEventId);
  assert.equal(await dashboardGoals.locator('.vx-club-scored').count(), 0);
  console.log('Projected Goals passed: placement, both Gameweeks, opponents and recorded goals.');
  assert.equal(await dashboardGoals.locator('footer').count(), 0);
  for (const text of ['Market Odds', 'Model']) {
    assert.equal(await dashboardGoals.getByRole('button', { name: text, exact: true }).count(), 0);
  }
  const hasDashboardQuotes = dashboardFixtures.some(f => f.event === dashboardMeta.nextEventId && f.marketOdds);
  const forecastSource = dashboardGoals.getByRole('combobox', { name: 'Forecast source' });
  assert.equal(await forecastSource.count(), hasDashboardQuotes ? 1 : 0);
  if (hasDashboardQuotes) {
    await forecastSource.selectOption('model');
    assert.equal(await forecastSource.inputValue(), 'model');
    assert.equal(await modelMarketOdds.innerText(), initialModelMarket);
    await forecastSource.selectOption('auto');
  }
  console.log('Projection footer cleanup passed: no duplicate odds labels.');
  assert.equal(await modelMarketOdds.innerText(), initialModelMarket);
  console.log('Model Market Odds passed: next Gameweek and both sources stay visible when switching views.');
  assert.doesNotMatch(await page.locator('.vx-card--fixtures > header').innerText(), /Market quotes:|Match dates/);
  console.log('Dashboard Gameweek controls passed: dynamic labels and both selections.');
  await page.goto(base + '/#/review', { waitUntil: 'domcontentloaded' });
  await page.locator('.page--review .vx-hub-upper').waitFor({ timeout: 30000 });

  // Use a public, read-only team ID for UI coverage. The same ID may resolve
  // to live official data OR to an archived demo, depending on upstream access.
  // Check provenance instead of assuming either source; never save a Transfer Lab plan.
  await page.goto(base + '/#/command', { waitUntil: 'domcontentloaded' });
  await page.locator('#fpl-review-team-id').fill('999999');
  const entryResponsePromise = page.waitForResponse(response =>
    new URL(response.url()).pathname === '/api/vortex/entry/999999' &&
    new URL(response.url()).searchParams.get('refresh') === '1', { timeout: 30000 });
  await page.getByRole('button', { name: 'ENTER', exact: true }).click();
  await page.locator('.page--command:not(.page--review) .vx-soccer-pitch').waitFor({ timeout: 30000 });
  const dashboard = page.locator('.page--command:not(.page--review)');
  const entryResponse = await entryResponsePromise;
  assert.equal(entryResponse.status(), 200);
  const entryJson = await entryResponse.json();
  // The fallback pitch can render before the manager request completes.
  // Wait for the same manager identity before checking the squad and armbands.
  await dashboard.locator('.vx-squad-scorebox__team strong')
    .and(dashboard.getByText(entryJson.teamName, { exact: true })).waitFor({ timeout: 30000 });
  assert.equal((await dashboard.locator('.vx-squad-scorebox__team strong').textContent())?.trim(), entryJson.teamName);
  assert.equal(await dashboard.locator('.vx-pitch-formation .vx-pitch-player--dashboard').count(), 11, 'Dashboard must render 11 actual starting slots');
  assert.equal(await dashboard.locator('.vx-pitch-bench .vx-pitch-player--dashboard').count(), 4, 'Dashboard must render four substitute slots');
  assert.equal(await dashboard.locator('.vx-pitch-portrait img').count(), 15, 'Each squad card needs a portrait or existing fallback');
  assert.equal(await dashboard.locator('.vx-pitch-score').count(), 15, 'Every player needs an explicit points or unavailable value');
  assert.equal(await dashboard.locator('.vx-pitch-armband.is-cap').count(), 1);
  assert.equal(await dashboard.locator('.vx-pitch-armband.is-vice').count(), 1);
  const pitchTitle = await dashboard.locator('.vx-soccer-pitch').getAttribute('title');
  if (pitchTitle?.startsWith('Recorded points')) {
    for (const [flag, armband] of [['isCaptain','is-cap'], ['isViceCaptain','is-vice']]) {
      const pick = entryJson.picks.find(row => row[flag]);
      assert.ok(pick, 'Official recorded lineup must include the selected ' + flag);
      const player = entryJson.players.find(row => row.id === pick.element);
      assert.ok(player, 'Official armband player must be present in the squad feed');
      const card = dashboard.locator('.vx-pitch-player--dashboard').filter({ has: page.locator('.vx-pitch-armband.' + armband) });
      assert.ok((await card.getAttribute('aria-label'))?.startsWith(player.fullName + ','));
      assert.equal(await card.locator('.vx-pitch-score').evaluate(score => score.firstChild?.textContent), String(player.eventPoints * Math.max(1, pick.multiplier)));
    }
  }
  assert.equal(await dashboard.locator('.vx-dashboard-pitch-context').count(), 0, 'Redundant squad teaching banner must stay removed');
  assert.match(pitchTitle, /Recorded points|Forecast points|Historical player scores unavailable/);
  const provenance = entryJson.provenance?.kind;
  const badgeLocator = dashboard.locator('.vx-squad-scorebox__team small');
  const badge = await badgeLocator.count() ? await badgeLocator.textContent() : null;
  if (provenance === 'demo') assert.match(badge ?? '', /DEMO DATA · NOT LIVE/);
  else if (provenance === 'archived') assert.match(badge ?? '', /ARCHIVED DATA · NOT LIVE/);
  else if (provenance !== 'official') assert.match(badge ?? '', /SOURCE UNVERIFIED · NOT LIVE/);
  else assert.equal(badge, null, 'Verified public team must not be mislabeled as demo');
  for (const width of [320, 390, 768, 1440]) {
    await page.setViewportSize({ width, height: 950 });
    const rect = await dashboard.locator('.vx-soccer-pitch').boundingBox();
    assert.ok(rect && rect.x >= -2 && rect.x + rect.width <= width + 2, `Dashboard pitch escapes the viewport at ${width}px`);
    if (width === 1440) {
      const pitchCard = await dashboard.locator('.vx-card--pitch').boundingBox();
      const fixturesCard = await dashboard.locator('.vx-fixture-rail').boundingBox();
      const goalsCard = await dashboard.locator('.vx-card--goals').boundingBox();
      assert.ok(pitchCard && fixturesCard && goalsCard, 'Dashboard must include pitch, GW fixtures, and projected goals');
      assert.ok(pitchCard.x + pitchCard.width <= fixturesCard.x + 2,
        'Desktop Dashboard pitch must stay LEFT of the fixtures panel');
      assert.ok(Math.abs(pitchCard.y - fixturesCard.y) < 8,
        'Desktop pitch and data rail must align at the top');
    }
    if (width === 320 || width === 390 || width === 1440) {
      const pitchCard = await dashboard.locator('.vx-card--pitch').boundingBox();
      const fixturesCard = await dashboard.locator('.vx-fixture-rail').boundingBox();
      const oddsCard = await dashboard.getByRole('region', { name: 'Model Market Odds' }).boundingBox();
      const goalsCard = await dashboard.locator('.vx-card--goals').boundingBox();
      assert.ok(pitchCard && fixturesCard && oddsCard && goalsCard);
      assert.ok(goalsCard.y >= oddsCard.y + oddsCard.height - 2 &&
        goalsCard.x >= fixturesCard.x - 2 &&
        goalsCard.x + goalsCard.width <= fixturesCard.x + fixturesCard.width + 2,
        'Projected Goals must sit below Model Market Odds inside the data rail');
      if (width < 1440) assert.ok(fixturesCard.y >= pitchCard.y + pitchCard.height - 2,
        'Pitch and data rail must stack on mobile');
    }
    if (width === 390 || width === 1440) {
      await page.screenshot({ path: `test-results/planner/dashboard-pitch-${width}.png`, fullPage: true });
    }
  }
  // Exercise the real rendered Dashboard export as well as isolated PNG fixtures.
  await page.setViewportSize({width:1440,height:1000});
  await dashboard.locator('.vx-card--pitch').getByRole('button',{name:'Save as a PNG image',exact:true}).click();
  await Promise.race([
    page.locator('.png-save-dialog img').waitFor({timeout:60000}),
    page.locator('.toast--error').filter({hasText:/PNG|pitch|image|save/i}).waitFor({timeout:60000}).then(async()=>{throw Error('Dashboard PNG export: '+await page.locator('.toast--error').innerText());}),
  ]);
  const [pitchDownload]=await Promise.all([
    page.waitForEvent('download',{timeout:30000}),
    page.getByRole('link',{name:'Download PNG',exact:true}).click(),
  ]);
  const pitchBytes=await readFile(await pitchDownload.path());
  assert.deepEqual([...pitchBytes.subarray(0,8)],[137,80,78,71,13,10,26,10]);
  assert.deepEqual([pitchBytes.readUInt32BE(16),pitchBytes.readUInt32BE(20)],[3840,2160]);
  await page.locator('.png-save-dialog').waitFor({state:'detached',timeout:15000});
  // Restore a clean manager-free Planner session for existing browser assertions.
  // Navigation alone retains React state, so remount after clearing storage.
  await page.evaluate(() => localStorage.removeItem('vortex:linkedManagerId'));
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto(base + '/#/optimizer', { waitUntil: 'domcontentloaded' });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: 'Plan', exact: true }).waitFor({ timeout: 90000 });
  assert.equal(await page.locator('.planner-team-link').count(), 1, 'Planner must retain the team loader');
  const managerInput = page.getByRole('textbox', { name: 'FPL Team ID' });
  const loadTeamButton = page.getByRole('button', { name: 'Load team' });
  assert.ok(await loadTeamButton.isDisabled(), 'Empty manager ID must not initiate a fetch');
  await managerInput.fill('123456');
  assert.ok(await loadTeamButton.isEnabled(), 'A syntactically valid manager ID enables team sync');
  await managerInput.fill('');
  await page.goto(base + '/#/players', { waitUntil: 'domcontentloaded' });
  const predictions = page.getByRole('region', { name: 'Player Predictions' });
  await predictions.waitFor({ timeout: 30000 });
  const gwSelect = page.getByRole('combobox', { name: 'Prediction Gameweek' });
  const firstGw = Number(await gwSelect.inputValue());
  const laterGw = String(firstGw + 1);
  await gwSelect.selectOption(laterGw);
  assert.match(await predictions.locator('thead').innerText(), new RegExp(`GW${laterGw} xPts`, 'i'));
  assert.match(await predictions.locator('thead').innerText(), /Selected%/i);
  assert.match(await predictions.locator('thead').innerText(), /Next 8 Fixtures/i);
  assert.doesNotMatch(await predictions.locator('thead').innerText(), /Legacy xP/i);
  const row = predictions.locator('tbody tr').first();
  assert.ok(await row.locator('.fixture-inline .fdr-chip').count()>=8,'All eight GW fixture cells must be present (doubles have extra tiles)');
  assert.ok(await row.locator('.vx-players-identity-price').count()===1,'Price belongs underneath player name');
  await page.screenshot({path:'test-results/planner/players-eight-fixtures-desktop.png',fullPage:true});
  await page.setViewportSize({width:390,height:900});
  const scrollRect=await page.locator('.player-table-scroll').boundingBox();
  assert.ok(scrollRect && scrollRect.x>=-2 && scrollRect.x+scrollRect.width<=392,'Mobile player results must scroll inside viewport');
  await page.screenshot({path:'test-results/planner/players-eight-fixtures-mobile.png',fullPage:true});
  await page.setViewportSize({width:1440,height:1000});
  await page.getByRole('checkbox', { name: /Only players with GW/ }).check();
  await page.getByRole('checkbox', { name: /Only players with GW/ }).uncheck();
  const [csvDownload] = await Promise.all([
    page.waitForEvent('download', { timeout: 25000 }),
    page.getByRole('button', { name: new RegExp(`Export GW${laterGw} CSV`) }).click(),
  ]);
  assert.ok(csvDownload.suggestedFilename().endsWith(`-gw${laterGw}.csv`));
  const csvText = await readFile(await csvDownload.path(), 'utf8');
  assert.match(csvText, new RegExp('GW'+laterGw+'_'));
  assert.ok(csvText.split('\n').length > 2, 'Downloaded CSV must contain actual rows');
  // H2H opens a new browser page; original Players selections and route must remain intact.
  // Explicitly synthetic browser response: exercise selected-GW aggregation,
  // not a claim that fixture scores were retrieved from a real manager.
  await page.context().route('**/api/vortex/player-history/*', async route => {
    const id = Number(route.request().url().split('/').at(-1));
    await route.fulfill({ status: 200, contentType: 'application/json',
      body: JSON.stringify({ playerId: id, source:'official-fpl-element-summary', capturedAt:new Date().toISOString(),
        matches:Array.from({length:38},(_,i)=>({fixtureId:id*100+i+1,gw:i+1,
          starts:1,minutes:90,totalPoints:7,goals:1,assists:0,cleanSheets:0,xG:.4,xA:.1})) }) });
  });
  const oldPlayerUrl = page.url();
  const [h2h] = await Promise.all([
    page.context().waitForEvent('page', { timeout:30000 }),
    page.getByRole('button', { name:/Open H2H Player Comparison/ }).click(),
  ]);
  await h2h.locator('.vx-h2h-workspace').waitFor({ timeout:30000 });
  assert.equal(page.url(),oldPlayerUrl,'Opening H2H must preserve the original Players page');
  for(let i=0;i<5;i++) {
    await h2h.locator('.vx-h2h-search-results button:not([disabled])').first().click();
  }
  const cards=h2h.locator('.vx-h2h-player-card');
  assert.equal(await cards.count(),5,'Five selected players must all render');
  const fiveNames=await cards.locator('h3').allTextContents();
  const pointsCell=cards.first().locator('.vx-h2h-metrics > div').filter({hasText:'FPL points'}).locator('strong');
  await h2h.waitForFunction(()=>Array.from(document.querySelectorAll('.vx-h2h-metrics strong')).some(el=>/\d/.test(el.textContent??'')),null,{timeout:30000});
  const selectedStart=Number(await h2h.locator('.vx-h2h-range select').first().inputValue());
  const selectedEnd=Number(await h2h.locator('.vx-h2h-range select').nth(1).inputValue());
  assert.equal(await pointsCell.innerText(),String(7*(selectedEnd-selectedStart+1)),'H2H must sum recorded points over selected settled GW range');
  assert.equal(new Set(fiveNames).size,5,'Duplicate comparison players not permitted');
  const compareUrl=h2h.url();
  assert.match(compareUrl,/#\/compare\?ids=/);
  const posSelect=h2h.locator('.vx-h2h-selector select').first();
  await posSelect.selectOption('DEF');
  assert.equal(await cards.count(),5,'Search filters must not remove pinned players');
  await h2h.locator('.vx-h2h-selection-list li').nth(4).locator('button').first().click();
  const afterMove=await cards.locator('h3').allTextContents();
  assert.equal(afterMove[3],fiveNames[4],'Move-up should reorder the fifth selected player');
  await h2h.locator('.vx-h2h-selection-list li').first().locator('button').last().click();
  assert.equal(await cards.count(),4,'Remove must remove only selected player');
  await h2h.goto(compareUrl,{waitUntil:'domcontentloaded'});
  await h2h.reload({waitUntil:'domcontentloaded'});
  await cards.first().waitFor({timeout:30000});
  assert.equal(await cards.count(),5,'Direct new-tab comparison route must restore all five IDs');
  const minutesCheckbox=h2h.getByRole('checkbox',{name:'Minutes'});
  await minutesCheckbox.uncheck();
  assert.ok(!(await cards.first().innerText()).includes('Minutes'));
  await minutesCheckbox.check();
  const startRange=h2h.locator('.vx-h2h-range select').first();
  if ((await startRange.locator('option').count())>1) {
    await startRange.selectOption('1');
    assert.match(await h2h.locator('.vx-h2h-header').innerText(),/GW1/);
  }
  await h2h.setViewportSize({width:390,height:850});
  const compRect=await h2h.locator('.vx-h2h-cards').boundingBox();
  assert.ok(compRect && compRect.x>=-2 && compRect.x+compRect.width<=392,'Mobile comparison must scroll inside viewport');
  await h2h.screenshot({path:'test-results/planner/h2h-five-mobile.png',fullPage:true});
  await h2h.setViewportSize({width:1440,height:900});
  await h2h.screenshot({path:'test-results/planner/h2h-five-desktop.png',fullPage:true});
  await h2h.close();
  await page.context().unroute('**/api/vortex/player-history/*');
  await page.goto(base + '/#/optimizer', { waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: 'Plan', exact: true }).waitFor({ timeout: 90000 });
  await page.waitForLoadState('networkidle', { timeout: 30000 }).catch(() => {});
  const sourceBadges = page.locator('.vx-planner-data-flags b');
  assert.equal(await sourceBadges.count(), 2, 'Planner must distinguish official FPL retrieval and bookmaker odds confidence');
  assert.match(await sourceBadges.nth(0).innerText(), /FPL: (fresh|stale|unverified|unavailable)/i);
  assert.match(await sourceBadges.nth(1).innerText(), /ODDS: (fresh|stale|unverified|unavailable)/i);
  const health = await page.request.get((process.env.PLANNER_BASE_URL ?? 'http://127.0.0.1:3000') + '/api/vortex/data-status');
  assert.equal(health.status(), 200, 'Public source-health route must be available');
  const healthJson = await health.json();
  assert.ok(healthJson.officialFpl && healthJson.market && healthJson.model);
  assert.ok(['fresh', 'stale', 'unverified', 'unavailable'].includes(healthJson.officialFpl.state));
  assert.equal(healthJson.model.calibration, 'unverified', 'Provisional model must not claim calibrated forecasts');
  assert.ok(!JSON.stringify(healthJson).includes('ODDS_API_KEY'), 'Source-health API must not expose credentials');
  const manual = page.getByRole('region', { name: 'Manual Plan', exact: true });
  await manual.waitFor();
  assert.equal(await manual.locator('.vx-tp-pitch-card').count(), 15);
  assert.equal(await manual.locator('.vx-tp-formation .vx-tp-pitch-card').count(), 11);
  assert.equal(await manual.locator('.vx-tp-bench-tray .vx-tp-pitch-card').count(), 4);
  assert.equal(await manual.locator('.vx-tp-pitch-avatar img').count(), 15);
  for (const card of await manual.locator('.vx-tp-bench-tray .vx-tp-pitch-card').all()) {
    const name = await card.locator('.vx-tp-name-bar').boundingBox();
    const bounds = await card.boundingBox();
    assert.ok(name && bounds && name.y + name.height <= bounds.y + bounds.height, 'Bench name/photo cards must not be clipped');
  }

  assert.equal(await page.getByRole('region', { name: 'Exact no-chip Solver' }).count(), 0);
  assert.equal(await manual.getByRole('button', { name: /Run.*Solver|Optimise|Auto-pick/ }).count(), 0);
  assert.equal(await page.locator('.vx-planner-fixtures tbody tr').count(), 20);
  const fdrBox = await page.locator('.vx-planner-fixtures').boundingBox();
  const directorBox = await page.getByRole('region', { name: 'Director of Football', exact: true }).boundingBox();
  assert.ok(fdrBox && directorBox && fdrBox.y >= directorBox.y + directorBox.height, 'FDR follows Director of Football');
  assert.equal(await page.getByRole('combobox', { name: 'Select planning gameweek' }).locator('option').count(), 10);
  await page.getByRole('combobox', { name: 'Fixture gameweeks' }).selectOption('5');
  assert.equal(await page.locator('.vx-planner-fixtures thead th').count(), 7);
  await page.getByRole('combobox', { name: 'Fixture gameweeks' }).selectOption('10');
  await page.getByRole('button', { name: 'Sort by average difficulty' }).click();
  const idsBefore = await manual.locator('.vx-tp-pitch-card').evaluateAll(cards => cards.map(c => c.getAttribute('data-tp-pitch-player')));
  const starter = manual.locator('.vx-tp-formation .vx-tp-pitch-card').first();
  const starterId = await starter.getAttribute('data-tp-pitch-player');
  await starter.getByRole('button', { name: /^Swap/ }).click();
  assert.equal(await manual.locator('.vx-tp-formation .is-sub-target').count(), 0, 'Starter swaps never select another starter');
  const benchTarget = manual.locator('.vx-tp-bench-tray .is-sub-target').first();
  const benchId = await benchTarget.getAttribute('data-tp-pitch-player');
  await benchTarget.click();
  assert.equal(await manual.locator(`.vx-tp-formation [data-tp-pitch-player="${benchId}"]`).count(), 1);
  assert.equal(await manual.locator(`.vx-tp-bench-tray [data-tp-pitch-player="${starterId}"]`).count(), 1);
  assert.deepEqual((await manual.locator('.vx-tp-pitch-card').evaluateAll(cards => cards.map(c => c.getAttribute('data-tp-pitch-player')))).sort(), [...idsBefore].sort());
  await manual.getByRole('button', { name: 'Undo', exact: true }).click();
  assert.equal(await manual.locator(`.vx-tp-formation [data-tp-pitch-player="${starterId}"]`).count(), 1);
  // Benching the captain must leave distinct captain/vice choices inside the XI.
  const captainCard = manual.locator('.vx-tp-formation .vx-tp-pitch-card').filter({ has: page.locator('.vx-tp-armband.is-cap') });
  const oldCaptainId = await captainCard.getAttribute('data-tp-pitch-player');
  await captainCard.getByRole('button', { name: /^Swap/ }).click();
  await manual.locator('.vx-tp-bench-tray .is-sub-target').first().click();
  const nextCaptain = await manual.getByRole('combobox', { name: 'Manual captain', exact: true }).inputValue();
  const nextVice = await manual.getByRole('combobox', { name: 'Manual vice', exact: true }).inputValue();
  assert.notEqual(nextCaptain, oldCaptainId);
  assert.notEqual(nextCaptain, nextVice);
  assert.equal(await manual.locator(`.vx-tp-formation [data-tp-pitch-player="${nextCaptain}"]`).count(), 1);
  await manual.getByRole('button', { name: 'Undo', exact: true }).click();
  // Transfer uses the existing Players page, with legal Select buttons.
  const expensive = manual.locator('.vx-tp-formation .vx-tp-pitch-card').nth(await manual.locator('.vx-tp-formation .vx-tp-pitch-card').evaluateAll(cards => {
    let at=0, price=-1; cards.forEach((c,i)=>{const v=parseFloat(c.querySelector('.vx-tp-price-pill')?.textContent?.replace(/[^0-9.]/g,''))||0;if(v>price){at=i;price=v;}});return at;
  }));
  const outId = await expensive.getAttribute('data-tp-pitch-player');
  await expensive.getByRole('button', { name: /^Transfer out/ }).click();
  const picker = page.getByRole('region', { name: 'Choose transfer replacement' });
  await picker.waitFor();
  assert.equal(await picker.getByRole('region', { name: 'Player Predictions', exact: true }).count(), 1);
  const incoming = picker.locator('button[data-select-player]:enabled').first();
  await incoming.waitFor();
  const inId = await incoming.getAttribute('data-select-player');
  await incoming.focus(); await page.keyboard.press('Enter');
  await manual.waitFor();
  assert.equal(await manual.locator(`[data-tp-pitch-player="${outId}"]`).count(), 0);
  assert.equal(await manual.locator(`[data-tp-pitch-player="${inId}"]`).count(), 1);
  assert.equal(await manual.locator('.vx-tp-pitch-card').count(), 15);
  // Save-as-new never changes another saved plan; switching analytical sections preserves drafts.
  await manual.getByRole('button', { name: 'Save plan', exact: true }).click();
  await page.getByText('Saved on this device.', {exact:true}).waitFor();
  assert.equal(await page.getByText('Could not save on this device. Your draft is still open.',{exact:true}).count(),0);
  const storedOnce = await page.evaluate(()=>localStorage.getItem('vortex:transferPlans:v1:template'));
  assert.equal(JSON.parse(storedOnce).length, 1);
  await manual.getByRole('textbox', { name: 'Manual plan name' }).fill('Manual Plan B');
  await manual.getByRole('button', { name: 'Save as new', exact: true }).click();
  const storedTwice = await page.evaluate(()=>JSON.parse(localStorage.getItem('vortex:transferPlans:v1:template')));
  assert.equal(storedTwice.length, 2);
  const secondSaved = storedTwice.find(p=>p.name==='Manual Plan B');
  assert.ok(secondSaved);
  assert.equal(await manual.getByRole('combobox',{name:'Manual saved plan',exact:true}).inputValue(),secondSaved.id);
  assert.equal(await page.getByText('Could not save on this device. Your draft is still open.',{exact:true}).count(),0);
  const originalSaved = JSON.parse(storedOnce)[0];
  assert.deepEqual(storedTwice.find(p=>p.id===originalSaved.id), originalSaved);
  // Arbitrary saved selections retain their decisions and results across worker progress/state updates.
  await page.getByRole('button', { name: 'Solver', exact: true }).click();
  await page.getByRole('button', { name: 'Simulation', exact: true }).click();
  for (const saved of [originalSaved, secondSaved]) {
    await page.getByRole('combobox',{name:'Active saved planning scenario'}).selectOption(saved.id);
    await waitForSimulation();
    const filePromise = page.waitForEvent('download');
    await page.getByRole('button',{name:'Export simulation JSON',exact:true}).click();
    const file = await filePromise;
    const payload = JSON.parse(await readFile(await file.path(),'utf8'));
    assert.equal(payload.selectedPlan.id,saved.id);
    assert.equal(payload.result.sourcePlan.id,saved.id);
    assert.deepEqual(payload.input.manualPlan.transfers,saved.transfers);
    assert.match(payload.inputVersion,/^sha256:[0-9a-f]{64}$/);
    assert.ok(payload.result.monteCarlo.paths.some(path=>path.id==='saved_manual'));
    assert.ok(await page.getByText(/Versus saved plan:/).count()>0);
  }
  assert.deepEqual(await page.evaluate(()=>JSON.parse(localStorage.getItem('vortex:transferPlans:v1:template'))),storedTwice);
  await page.getByRole('button',{name:'Plan',exact:true}).click();
  for (const width of [320,375,390,414,768,1280,1920]) {
    await page.setViewportSize({ width, height: 900 });
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth) <= width, `Manual Plan overflows at ${width}px`);
    if(width===390)await page.screenshot({path:'test-results/planner/manual-plan-mobile.png',fullPage:true});
  }
  await page.setViewportSize({width:1440,height:1000});
  await page.screenshot({path:'test-results/planner/manual-plan-desktop.png',fullPage:true});
  // Keep the original stored plan immutable while later simulator checks run.
  const pitchClass = await manual.locator('.vx-soccer-pitch').getAttribute('class');
  await page.evaluate(()=>{localStorage.removeItem('vortex:transferPlans:v1:template');localStorage.setItem('vortex:selectedTransferPlan:v1:template','__live__');});
  await page.reload({waitUntil:'domcontentloaded'});
  await page.getByRole('region',{name:'Manual Plan',exact:true}).waitFor();

  // Fix 4: Verify VORTEX 4-band fill & White-on-Red / Black-on-other text contrast on Fixture Matrix
  await page.goto((process.env.PLANNER_BASE_URL ?? 'http://127.0.0.1:3000') + '/#/fixtures', { waitUntil: 'domcontentloaded' });
  await page.locator('.forecast-tile').first().waitFor({ timeout: 30000 });
  const contrastReport = await page.evaluate(() => {
    const cells = Array.from(document.querySelectorAll('.forecast-tile__opponent, .forecast-tile__value, .fm-overall-value, .fm-average-value'));
    let redChecked = 0;
    let otherChecked = 0;
    for (const el of cells) {
      const cs = getComputedStyle(el);
      const bg = cs.backgroundColor;
      const target = el.querySelector('strong') ?? el;
      const fg = getComputedStyle(target).color;
      if (bg === 'rgb(214, 40, 73)') {
        if (fg !== 'rgb(255, 255, 255)') return { ok: false, bg, fg };
        redChecked += 1;
      } else if (bg === 'rgb(64, 217, 156)' || bg === 'rgb(69, 200, 206)' || bg === 'rgb(245, 158, 66)') {
        if (fg !== 'rgb(0, 0, 0)') return { ok: false, bg, fg };
        otherChecked += 1;
      }
    }
    return { ok: true, redChecked, otherChecked };
  });
  assert.equal(contrastReport.ok, true, `Unexpected tile text colour: ${JSON.stringify(contrastReport)}`);
  assert.ok(contrastReport.otherChecked > 0, 'Expected non-red VORTEX fill bands on Fixture Matrix');
  await page.screenshot({ path: 'test-results/planner/fix4-fixture-matrix.png' });

  await page.goto((process.env.PLANNER_BASE_URL ?? 'http://127.0.0.1:3000') + '/#/optimizer', { waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: 'Plan', exact: true }).waitFor({ timeout: 30000 });
  const workspaceChoices = page.getByRole('group', { name: 'Planner workspaces' });
  assert.deepEqual((await workspaceChoices.locator('.subtab-btn span').allTextContents()).map(label => label.trim()),
    ['Plan', 'Solver'], 'Planner exposes exactly two primary workspaces');
  assert.equal(await page.getByRole('group', { name: 'Solver views' }).count(), 0,
    'Simulation controls stay hidden until Solver is selected');
  await page.getByRole('button', { name: 'Solver', exact: true }).click();
  const solverViews = page.getByRole('group', { name: 'Solver views' });
  assert.deepEqual((await solverViews.locator('button span').allTextContents()).map(label => label.trim()),
    ['Recommendations', 'Simulation'], 'Simulation belongs inside Solver');
  await page.getByRole('button', { name: 'Simulation', exact: true }).click();
  await waitForSimulation();
  assert.ok(await page.locator('.mc-range-row').count() >= 3, 'Expected hold, transfers and chip strategies');
  const jsonDownload = page.waitForEvent('download');
  await page.getByRole('button',{name:'Export simulation JSON',exact:true}).click();
  const firstSimulation = JSON.parse(await readFile(await (await jsonDownload).path(),'utf8'));
  await page.getByRole('button',{name:'Run simulation',exact:true}).click();
  await waitForSimulation();
  const repeatDownload = page.waitForEvent('download');
  await page.getByRole('button',{name:'Export simulation JSON',exact:true}).click();
  const repeatSimulation = JSON.parse(await readFile(await (await repeatDownload).path(),'utf8'));
  assert.deepEqual(repeatSimulation.result.monteCarlo,firstSimulation.result.monteCarlo);
  assert.equal(repeatSimulation.inputVersion,firstSimulation.inputVersion);
  const simulationCsvDownload = page.waitForEvent('download');
  await page.getByRole('button',{name:'Export simulation CSV',exact:true}).click();
  const actualCsv = await readFile(await (await simulationCsvDownload).path(),'utf8');
  assert.ok(actualCsv.includes(firstSimulation.inputVersion));
  assert.equal(actualCsv.split('\r\n').length,firstSimulation.result.monteCarlo.paths.length+2);
  assert.equal(await page.getByText('Recommended plan', { exact: true }).count(), 1);
  assert.ok(await page.getByText(/Versus best transfer plan \(chips saved\):/).count() >= 2);
  assert.ok(await page.getByText(/Win share sampling interval \(95%\):/).count() >= 2);
  await page.getByText('Simulation details',{exact:true}).click();
  assert.ok(await page.getByText(/not a probability of a green arrow/).isVisible());
  await page.getByText('Simulation details',{exact:true}).click();
  assert.equal(await page.locator('.vx-soccer-pitch:visible').count(), 0, 'Only the selected section should be visible');
  await page.screenshot({ path: 'test-results/planner/simulation-desktop.png', fullPage: true });
  await page.getByRole('button', { name: 'Solver', exact: true }).click();
  await page.getByRole('button',{name:'Run Solver',exact:true}).click();
  await page.getByRole('region', { name: 'Joint chip schedule' }).waitFor({timeout:120000});
  assert.ok(await page.locator('.chip-matrix-table tbody tr').count() > 0);
  assert.equal(await page.locator('.strategy-gw-strip button').count(), 10);
  assert.equal(await page.locator('.strategy-pitch .strategy-pitch-player').count(), 11);
  assert.equal(await page.locator('.strategy-bench > div').count(), 4);
  assert.equal(await page.locator('.strategy-pitch .projection-card-points b').count(), 11);
  assert.equal(await page.locator('.strategy-bench .projection-card-points b').count(), 4);
  for (const value of await page.locator('.strategy-pitch .projection-card-points b').allTextContents())
    assert.match(value, /^\d+\.\d{2}$/, 'Solver cards retain two-decimal model values');
  assert.equal(await page.locator('.strategy-pitch .projection-card-photo .club-badge').count(), 11);
  for (const width of [320, 390, 768, 1440]) {
    await page.setViewportSize({width,height:950});
    for (const card of await page.locator('.strategy-pitch .projection-card').all()) {
      const points = card.locator('.projection-card-points b');
      assert.ok(Number.parseFloat(await points.evaluate(el=>getComputedStyle(el).fontSize)) >= 16);
      const rect=await card.boundingBox();
      assert.ok(rect && rect.x >= -2 && rect.x+rect.width <= width+2, `Solver card clipped at ${width}px`);
    }
    await page.screenshot({path:`test-results/planner/solver-projections-${width}.png`,fullPage:true});
  }
  await page.setViewportSize({width:1440,height:1000});
  assert.equal(await page.getByRole('button', {name:'Automatic',exact:true}).getAttribute('aria-pressed'),'true');
  await page.getByRole('button', {name:'Manual chips',exact:true}).click();
  await page.getByRole('button',{name:'Run Solver',exact:true}).click();
  await page.getByRole('region', {name:'Joint chip schedule'}).waitFor({timeout:120000});
  assert.equal(await page.getByRole('button', {name:'Manual chips',exact:true}).getAttribute('aria-pressed'),'true');
  await page.getByRole('button', {name:'Automatic',exact:true}).click();
  await page.getByRole('button',{name:'Run Solver',exact:true}).click();
  await page.getByRole('region', {name:'Joint chip schedule'}).waitFor({timeout:120000});
  await page.screenshot({ path: 'test-results/planner/chips-desktop.png', fullPage: true });
  await page.getByRole('combobox', { name: 'Free transfers available' }).selectOption('0');
  await page.getByRole('button', { name: 'Simulation', exact: true }).click();
  await waitForSimulation();
  await page.getByRole('combobox', { name: 'Simulation draws' }).selectOption('10000');
  await page.getByText(/10,000 PAIRED DRAWS/).waitFor({ timeout: 120000 });
  await page.getByRole('combobox',{name:'Simulation chart plan'}).waitFor();
  await page.getByText('Exact weekly points',{exact:true}).click();
  assert.ok(await page.locator('.simulation-chart tbody tr').count()>0);
  for (const value of await page.locator('.simulation-chart tbody td').allTextContents())
    assert.match(value,/^-?\d+\.\d{2}$/);
  await page.getByText('Exact weekly points',{exact:true}).click();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: 'test-results/planner/simulation-mobile.png', fullPage: true });
  const bodyWidth = await page.evaluate(() => document.documentElement.scrollWidth);
  assert.ok(bodyWidth <= 406, 'Planner should keep page-level overflow within the narrow viewport');
  await page.getByRole('button', { name: 'Plan', exact: true }).click();
  await page.getByRole('region', {name:'Manual Plan',exact:true}).waitFor();
  assert.equal(await page.locator('.vx-soccer-pitch:visible').getAttribute('class'), pitchClass);
  assert.equal(await page.locator('[data-testid="vx-transfer-plans-modal"]').count(), 0, 'Plan is inline, not an automatic popup');
  await page.getByRole('button', { name: 'Plan', exact: true }).focus();
  await page.keyboard.press('Enter');
  assert.equal(await page.locator('[data-testid="vx-transfer-plans-modal"]').count(), 0);

  assert.equal(await page.locator('.vx-soccer-pitch').count(), 1, 'The selected section stays open');
  assert.deepEqual(failures, [], 'No uncaught page or worker errors');
  const solverContext = await browser.newContext({viewport:{width:1280,height:900},serviceWorkers:'block'});
  const solverPage = await solverContext.newPage();
  await solverPage.goto(base + '/#/optimizer',{waitUntil:'domcontentloaded'});
  await solverPage.getByRole('button',{name:'Solver',exact:true}).waitFor({timeout:90000});
  await solverPage.getByRole('button',{name:'Solver',exact:true}).click();
  assert.equal(await solverPage.getByRole('region',{name:'Joint chip schedule',exact:true}).count(),0);
  assert.equal(await solverPage.locator('.strategy-pitch .strategy-pitch-player').count(),11);
  assert.equal(await solverPage.getByRole('button',{name:'Run Solver',exact:true}).isEnabled(),true);
  assert.equal(await solverPage.getByRole('button',{name:'Stop',exact:true}).count(),0);
  await solverPage.getByRole('button',{name:'Edit Plan',exact:true}).click();
  await solverPage.getByRole('region',{name:'Manual Plan',exact:true}).waitFor();
  await solverPage.getByRole('button',{name:'Solver',exact:true}).click();

  await solverPage.getByRole('button',{name:'Run Solver',exact:true}).click();
  await solverPage.getByRole('region',{name:'Joint chip schedule'}).waitFor({timeout:120000});
  await solverPage.getByRole('button',{name:'Run Solver',exact:true}).click();
  await solverPage.getByRole('button',{name:'Stop',exact:true}).waitFor();
  await solverPage.getByRole('region',{name:'Joint chip schedule'}).waitFor({timeout:120000});
  await solverPage.getByRole('button',{name:'Manual chips',exact:true}).click();
  // A horizon that crosses the chip reset has two independently labelled inventories.
  const tripleCaptain = solverPage.locator('.strategy-chip-inventory').first()
    .getByRole('combobox',{name:/^Triple Captain gameweek(?: half [12])?$/});
  await tripleCaptain.waitFor();
  const chipGw = await tripleCaptain.locator('option').last().getAttribute('value');
  assert.match(chipGw, /^\d+$/, 'The active chip inventory must offer a playable gameweek');
  await tripleCaptain.selectOption(chipGw);
  await solverPage.getByRole('button',{name:'Run Solver',exact:true}).click();
  await solverPage.getByRole('region',{name:'Joint chip schedule'}).waitFor({timeout:120000});
  await solverPage.getByRole('group',{name:'Recommended gameweeks'}).getByText(`GW${chipGw}`,{exact:true}).click();
  await solverPage.getByRole('heading',{name:`GW${chipGw} · TC`,exact:true}).waitFor();
  const quietCopy=await solverPage.locator('body').innerText();
  for(const text of ['All chips spent','Saved transfers and chips stay fixed','Model forecast ·','Transfer recommendations stay on']) assert.ok(!quietCopy.includes(text),`Unexpected explanatory text: ${text}`);
  await solverPage.getByLabel('About the solver',{exact:true}).click();
  await solverPage.getByText('xPts are forecasts.',{exact:false}).waitFor();
  await solverPage.keyboard.press('Escape');
  assert.equal(await solverPage.getByText('xPts are forecasts.',{exact:false}).isVisible(),false);
  const beforeSolverSave = await solverPage.evaluate(()=>localStorage.getItem('vortex:transferPlans:v1:template'));
  await solverPage.getByRole('button',{name:'Save as new Plan',exact:true}).click();
  await solverPage.getByText('Solver proposal saved as a new Plan on this device.',{exact:true}).waitFor();
  const afterSolverSave=await solverPage.evaluate(()=>JSON.parse(localStorage.getItem('vortex:transferPlans:v1:template')??'[]'));
  const originalSolverPlans=JSON.parse(beforeSolverSave??'[]');
  assert.equal(afterSolverSave.length,originalSolverPlans.length+1);
  assert.deepEqual(afterSolverSave.slice(0,originalSolverPlans.length),originalSolverPlans);
  assert.equal(afterSolverSave.at(-1).chips[chipGw],'tc');
  assert.equal(await solverPage.getByRole('alert').count(),0);
  for(const width of [320,390,768,1280,1920]){
    await solverPage.setViewportSize({width,height:900});
    assert.ok(await solverPage.evaluate(()=>document.documentElement.scrollWidth)<=width+2,`Chip Strategy overflow at ${width}px`);
    assert.equal(await solverPage.locator('.strategy-pitch .strategy-player .player-avatar img').count(),11);
    await solverPage.evaluate(()=>window.scrollTo(0,0));
    await solverPage.screenshot({path:`test-results/planner/strategy-${width}.png`,fullPage:true});
  }
  await solverPage.getByRole('combobox',{name:'Free transfers available',exact:true}).selectOption('0');
  assert.equal(await solverPage.getByRole('region',{name:'Joint chip schedule',exact:true}).count(),0);
  assert.equal(await solverPage.getByRole('button',{name:'Save as new Plan',exact:true}).count(),0);
  await solverPage.getByRole('button',{name:'Run Solver',exact:true}).click();
  await solverPage.getByRole('button',{name:'Stop',exact:true}).click();
  await solverPage.getByText('Stopped. Run again.',{exact:true}).waitFor();
  await solverPage.getByRole('button',{name:'Run Solver',exact:true}).click();
  await solverPage.getByRole('region',{name:'Joint chip schedule'}).waitFor({timeout:120000});
  await solverPage.getByRole('button',{name:'Edit Plan',exact:true}).click();
  const manualSolverPlan=solverPage.getByRole('combobox',{name:'Manual saved plan',exact:true});
  await manualSolverPlan.selectOption(afterSolverSave.at(-1).id);
  assert.equal(await manualSolverPlan.inputValue(),afterSolverSave.at(-1).id);
  await solverPage.getByRole('button',{name:'Solver',exact:true}).click();
  await solverPage.clock.install();
  await solverPage.route('**/assets/planner.worker-*.js', route=>route.fulfill({status:200,contentType:'application/javascript',headers:{'cache-control':'no-store'},body:'self.onmessage = () => {};'}));
  await solverPage.getByRole('button',{name:'Run Solver',exact:true}).click();
  await solverPage.getByRole('button',{name:'Stop',exact:true}).waitFor();
  await solverPage.clock.fastForward(91_000);
  await solverPage.getByText('Solver timed out. Try fewer gameweeks or run again.',{exact:true}).waitFor();
  assert.equal(await solverPage.getByRole('button',{name:'Run Solver',exact:true}).isEnabled(),true);
  await solverPage.unroute('**/assets/planner.worker-*.js');
  await solverPage.clock.resume();
  await solverPage.getByRole('button',{name:'Run Solver',exact:true}).click();
  await solverPage.getByRole('region',{name:'Joint chip schedule'}).waitFor({timeout:120000});
  await solverPage.route('**/assets/planner.worker-*.js', route=>route.fulfill({status:200,contentType:'application/javascript',headers:{'cache-control':'no-store'},body:'self.onmessage = () => {};'}));
  await solverPage.getByRole('button',{name:'Simulation',exact:true}).click();
  await solverPage.getByRole('button',{name:'Stop simulation',exact:true}).waitFor();
  assert.equal(await solverPage.getByRole('button',{name:'Export simulation JSON',exact:true}).isEnabled(),false);
  await solverPage.getByRole('button',{name:'Stop simulation',exact:true}).click();
  await solverPage.getByText('Stopped. Run again.',{exact:true}).waitFor();
  await solverPage.getByRole('button',{name:'Run simulation',exact:true}).click();
  await solverPage.clock.fastForward(91000);
  await solverPage.getByText('Simulation timed out. Try fewer gameweeks or run again.',{exact:true}).waitFor();
  await solverPage.unroute('**/assets/planner.worker-*.js');
  await solverPage.clock.resume();
  await solverPage.getByRole('button',{name:'Run simulation',exact:true}).click();
  await solverPage.locator('.mc-paths-list .mc-range-row').first().waitFor({timeout:120000});
  await solverContext.close();

  // A fresh session with a blocked module-worker must recover into an explicit error state.
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.context().route('**/assets/planner.worker-*.js', route => route.abort());
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: 'Plan', exact: true }).waitFor({ timeout: 90000 });
  await page.getByRole('button', { name: 'Solver', exact: true }).click();
  await page.getByRole('button',{name:'Run Solver',exact:true}).click();
  await page.getByText('Simulation could not finish. Reload the page and try again.', { exact: true }).waitFor({ timeout: 30000 });
  console.log('Planner browser checks passed: production worker, tabs, zero FT, keyboard, mobile, worker failure recovery.');
} catch (error) {
  await page.screenshot({ path: 'test-results/planner/failure.png', fullPage: true });
  console.error((await page.locator('body').innerText()).slice(-16000));
  throw error;
} finally {
  await browser.close();
}


