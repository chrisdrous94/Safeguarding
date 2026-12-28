'use strict';
// Dev-only jsdom smoke test: boots the app and switches between every view,
// asserting no uncaught JS error occurs. This does NOT exercise real Apps
// Script calls (no login is performed — DB starts empty, matching a fresh
// unauthenticated load) and does NOT prove Chart.js/Lucide/network behaviour,
// since jsdom doesn't fetch external <script src> resources in this setup.
// It proves the view-switching / rendering code paths themselves don't throw.
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const repoRoot = path.join(__dirname, '..');
let html = fs.readFileSync(path.join(repoRoot, 'index.html'), 'utf8');

// Replace external <script src=...> tags (Tailwind/Lucide/Chart.js CDN) with
// minimal stubs of the globals they'd normally provide, rather than just
// deleting them — deleting them outright makes the very next inline script
// (`tailwind.config = {...}`) throw a ReferenceError that's an artifact of
// this test harness, not a real app bug. Chart.js is deliberately left
// unstubbed: it's lazy-loaded by the app itself (see loadChartJs()), and its
// absence here is exactly the "not fetched until needed" behaviour under test.
html = html.replace(/<script[^>]*\ssrc="[^"]*tailwindcss[^"]*"[^>]*><\/script>/, '<script>window.tailwind = { config: {} };</script>');
html = html.replace(/<script[^>]*\ssrc="[^"]*lucide[^"]*"[^>]*><\/script>/, '<script>window.lucide = { createIcons(){} };</script>');
html = html.replace(/<script[^>]*\ssrc="[^"]*chart\.js[^"]*"[^>]*><\/script>/, '');

const uncaughtErrors = [];
const consoleErrors = [];

const dom = new JSDOM(html, {
  url: 'https://example.org/',
  runScripts: 'dangerously',
  pretendToBeVisual: true,
  virtualConsole: (() => {
    const { VirtualConsole } = require('jsdom');
    const vc = new VirtualConsole();
    vc.on('error', (msg) => consoleErrors.push(String(msg)));
    vc.on('jsdomError', (err) => consoleErrors.push(err.message));
    return vc;
  })()
});

const { window } = dom;
window.scrollTo = () => {}; // jsdom has no layout or scrolling.

// Minimal fetch stub — boot() only reaches network code if a saved session
// exists in localStorage, which it never does on a fresh jsdom load.
window.fetch = () => Promise.reject(new Error('network disabled in smoke test'));

window.addEventListener('error', (e) => {
  uncaughtErrors.push((e.error && e.error.stack) || e.message);
});
window.addEventListener('unhandledrejection', (e) => {
  uncaughtErrors.push('Unhandled rejection: ' + (e.reason && e.reason.stack || e.reason));
});

function wait(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }

async function main() {
  // Let DOMContentLoaded (and boot()) fire.
  await wait(200);

  if (typeof window.boot !== 'function') {
    throw new Error('boot() was not defined on window — app failed to load');
  }
  if (typeof window.go !== 'function') {
    throw new Error('go() was not defined on window — app failed to load');
  }

  // Exercise the student list with school-sized data. The list must not
  // fall back to a full case scan for each student or sort comparison.
  window.eval(`
    ME.role='Lead DSL';
    DB.students=Array.from({length:1000},(_,i)=>({id:'perf_'+i,name:'Student '+i,year:'Year 5',form:'5A',flags:[]}));
    DB.cases=DB.students.flatMap((s,i)=>Array.from({length:5},(_,j)=>({
      id:s.id+'_'+j,studentId:s.id,studentName:s.name,date:'2026-01-01',
      risk:i===999?'Critical':'Low',status:'New',assignee:'',actions:[],category:'Other welfare'
    })));
    const originalStudentScan=casesForStudent;
    casesForStudent=()=>{ throw new Error('Student rendering performed a repeated full case scan'); };
    try {
      renderStudents();
      if(!document.querySelector('#studentGrid > button').textContent.includes('Student 999')) throw new Error('Highest-risk student was not first');
      $('stuSearch').value='Student 123';
      renderStudents();
      if(document.querySelectorAll('#studentGrid > button').length!==1) throw new Error('Student search returned the wrong results');
    } finally {
      casesForStudent=originalStudentScan;
      $('stuSearch').value='';
      const sample={student:'Student 1',studentId:'perf_1',dateMs:Date.now(),date:'2026-01-01',
        types:['Conflict'],location:'Hall',phase:'Primary',grade:'5',card:'Yellow',description:'<img src=x>',
        status:'Linked',activity:[],reviews:[],measures:[]};
      behaviourRows=[sample,{...sample},{...sample},{...sample,studentId:'',status:'Unlinked'}];
      go('behaviour');
      if(document.querySelectorAll('#bhResults details[ontoggle]').length!==4) throw Error('Missing incidents');
      if(!behaviourSignals()[0].reasons.includes('3 incidents in 7 days')) throw Error('Missing repetition signal');
      behaviourDetail(0,document.querySelector('#bhResults details[ontoggle]').lastElementChild);
      if(document.querySelector('#bhResults img')) throw Error('Incident HTML was not escaped');
      $('bhGroup').value='Unlinked';
      renderBehaviour();
      if(document.querySelectorAll('#bhResults details[ontoggle]').length!==1 ||
         document.querySelector('#bhResults .ws-stats strong').textContent!=='4') throw Error('Behaviour totals changed with selection');
      if(behaviourChronology('perf_1').length!==3 || behaviourChronology('').length) throw Error('Wrong linked history');
      ME.role='Teacher';
      applyRoleLayout();
      go('behaviour');
      if(CURRENT_VIEW==='behaviour'||behaviourRows.length||$('bhResults').textContent||behaviourChronology('perf_1').length)
        throw Error('Teacher could access behaviour');
      DB={students:[],cases:[],audit:[]};
      ME.role='Teacher';
    }
  `);
  console.log('PASS: student sorting and search with 1,000 students / 5,000 cases, without repeated case scans.');

  await window.eval(`(async () => {
    const original = scriptCall, calls = [];
    const oldSource=SOURCE, oldUrl=SCRIPT_URL;
    try {
      ME.role='Lead DSL'; ME.token='test';
      SOURCE='live'; SCRIPT_URL='https://example.org/test';
      scriptCall=async (action, params)=>{
        calls.push(action);
        if(action==='getCases' && !params.compact) throw Error('Expected compact sync');
        return {ok:true,status:'success',data:action==='listStudentMeta'?[{id:'s',name:'Test'}]:[],generatedAt:Date.now()};
      };
      applyRoleLayout();
      await Promise.all([syncData(),syncData()]);
      go('incidents');
      await Promise.resolve();
      for(const action of ['getBehaviour','getCases','listStudentMeta','getRoleLabels','listIncidentReports']){
        if(calls.filter(x=>x===action).length!==1) throw Error('Unexpected requests: '+calls.join(','));
      }
      if(!studentById('s') || !Array.isArray(incidentReports)) throw Error('Incomplete sync');
      incidentReports=[{type:'Incident',people:'Example A',location:'Hall',occurredAt:'2026-03-01T10:00'},
        {type:'Accident',people:'Example B',location:'Gym',occurredAt:'2026-03-02T10:00'}];
      $('wsIncidentQuery').value='gym';
      renderIncidentReports();
      const printed=printIncidentReport;
      let chosen;
      printIncidentReport=r=>chosen=r;
      document.querySelector('[data-print-report]').click();
      printIncidentReport=printed;
      if(chosen!==incidentReports[1] || $('incidentReportList').children.length!==1) throw Error('Wrong filtered report');
      $('wsDialog').showModal=function(){this.open=true};
      $('wsDialog').close=function(){this.open=false};
      workspaceSearch();
      $('wsQuery').value='Test';
      $('wsQuery').oninput();
      if(!$('wsResults').querySelector('button')) throw Error('Missing student in search');
      closeWorkspaceSearch();
      go('behaviour');
      if(incidentReports!==null || CURRENT_VIEW!=='behaviour') throw Error('Incident view did not clear');
      signOut();
      if(behaviourRows.length || incidentReports!==null) throw Error('Sign-out did not clear reports');
    } finally {
      scriptCall=original; SOURCE=oldSource; SCRIPT_URL=oldUrl;
    }
  })()`);
  console.log('PASS: compact sync, behaviour and incident reporting coexist.');
  const views = ['dashboard', 'concerns', 'students', 'families', 'tasks', 'analytics', 'audit', 'teacher-home'];
  for (const view of views) {
    window.go(view);
    await wait(20);
  }

  // Chronology needs a student in context; DB is empty in this test, so this
  // exercises the "no student selected" guard path rather than a real render —
  // still confirms it doesn't throw.
  window.go('chronology');
  await wait(20);

  await wait(100);

  console.log(`Views exercised: ${views.length + 1}`);
  console.log(`Console errors captured (informational, not a failure by themselves): ${consoleErrors.length}`);
  if (consoleErrors.length) {
    consoleErrors.slice(0, 10).forEach(m => console.log('  - ' + m));
  }

  if (uncaughtErrors.length) {
    console.error(`\nFAIL: ${uncaughtErrors.length} uncaught error(s) during boot/view switching:`);
    uncaughtErrors.forEach(e => console.error('  - ' + e));
    process.exitCode = 1;
    return;
  }

  console.log('\nPASS: app booted and switched every view with no uncaught errors.');
}

main().catch(err => {
  console.error('FAIL: smoke test threw:', err);
  process.exitCode = 1;
});
