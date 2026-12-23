import { useState, useEffect, useRef, useMemo } from "react";
import { supabase } from "./supabaseClient";
import { startI18n, applyLang, readLang, saveLang } from "./i18n";
const aiLang = () => (readLang() === "ja" ? "Japanese" : "English");   // language the AI should write in (follows the UI language)

// Legacy token names kept so existing components keep working, but every value now belongs to the new design language:
// cobalt accent (human), green = healthy (thing), cool grays for text and lines.
const C = {
  strong:   "#1B43D6",
  mid:      "#8FA8F0",
  weak:     "#DCE6FD",
  human:    "#2257F0",
  thing:    "#22A06B",
  critical: "#D92D20",
  warning:  "#D97706",
  bg:       "#F2F5FA",
  bgCard:   "#FFFFFF",
  border:   "#DCE3EE",
  text:     "#0D1530",
  textMid:  "#4A5570",
  textWeak: "#7A86A0",
};
// One typeface across the whole app (Inter; Noto Sans JP only as a fallback for Japanese project data)
const FONT = "'Inter','Noto Sans JP',sans-serif";
const scoreColor = (v) => v >= 70 ? C.thing : v >= 40 ? C.warning : C.critical;
// 内部データは100点満点のまま、表示のみ10点満点(小数第1位)に変換
const to10 = (v) => (v / 10).toFixed(1);

// ── Project State Contract ──
// 各Viewコンポーネント(GravityView/ScheduleView/StakeholderView/AlertPanel/
// EventTimeline/GhostSearch等)が前提とする全フィールドを「空状態」でColumn挙する。
// Demo PRJ(isSample:true)も新規作成PRJも、必ずこの関数の返り値をベースに
// フィールドを上書きする形で組み立てること。別にプロパティを手書きしない。
// role/name/parent形式の行から体制図(nodes/edges)を組み立てる。
// 各行を左から順に並べるだけだと非対称な体制で左に偏るため、
// 親は自分の子Nodesたちの中央(Columnの平均値)に配置する木構造レイアウトを行う。
function layoutOrgTree(rows) {
  const nodeMap = {};
  rows.forEach((r, i) => {
    nodeMap[r.role] = { id: "csv" + i, label: (r.role || "").replace(/\s+/g, "\n"), name: r.name || "", row: 0, col: 0, scope: "", note: "" };
  });

  const childrenOf = {};
  rows.forEach(r => {
    if (r.parent && nodeMap[r.parent]) (childrenOf[r.parent] = childrenOf[r.parent] || []).push(r.role);
  });
  const roots = rows.filter(r => !r.parent || !nodeMap[r.parent]).map(r => r.role);

  // 行(階層の深さ)をBFSで決定
  const queue = roots.map(role => ({ role, row: 0 }));
  const visitedRow = new Set();
  while (queue.length) {
    const { role, row } = queue.shift();
    if (visitedRow.has(role) || !nodeMap[role]) continue;
    visitedRow.add(role);
    nodeMap[role].row = row;
    (childrenOf[role] || []).forEach(childRole => queue.push({ role: childRole, row: row + 1 }));
  }

  // Column(横位置)をpost-orderで決定: 葉Nodesは左から順に、親Nodesは子NodesのColumnの平均値(=中央)に配置
  let leafCounter = 0;
  const colOf = {};
  const visiting = new Set();
  function assignCol(role) {
    if (colOf[role] !== undefined || !nodeMap[role]) return colOf[role] ?? 0;
    if (visiting.has(role)) return 0; // 循環参照ガード
    visiting.add(role);
    const kids = (childrenOf[role] || []).filter(k => nodeMap[k]);
    const col = kids.length === 0
      ? leafCounter++
      : kids.map(assignCol).reduce((a, b) => a + b, 0) / kids.length;
    colOf[role] = col;
    nodeMap[role].col = col;
    return col;
  }
  roots.forEach(assignCol);
  rows.forEach(r => { if (colOf[r.role] === undefined) assignCol(r.role); }); // 孤立Nodesの保険

  const cols = Object.values(nodeMap).map(n => n.col);
  const minCol = cols.length ? Math.min(...cols) : 0;
  Object.values(nodeMap).forEach(n => { n.col = n.col - minCol; }); // 左端を0に正規化

  const edges = [];
  rows.forEach(r => { if (r.parent && nodeMap[r.parent] && nodeMap[r.role]) edges.push([nodeMap[r.parent].id, nodeMap[r.role].id]); });

  return { nodes: Object.values(nodeMap), edges };
}

// Ghost CSV取込・新規作成モーダルのファイル取込、両方から使う共通関数。
// 抽出されたnodes/edges(候補)を既存のgravityにマージし、表示互換のcoupling等を計算する。
// ★モジュールのトップレベルに置くこと。App()の内側に置くと、別コンポーネント(CreateProjectModal等)の
//   スコープから見えなくなり「is not defined」エラーになる(実際に起きた不具合)。
function mergeExtractedGravity(existingGravity, extracted) {
  // AIの抽出結果は形が揺れうる(配Columnでない、null要素を含む等)ため、
  // ここで壊れた形を吸収し、以降の処理では正しい配Columnであることを保証する。
  const existingNodes = Array.isArray(existingGravity?.nodes) ? existingGravity.nodes : [];
  const existingIds = new Set(existingNodes.filter(n => n && n.id).map(n => n.id));
  const rawNodes = Array.isArray(extracted?.nodes) ? extracted.nodes : [];
  const rawEdges = Array.isArray(extracted?.edges) ? extracted.edges : [];
  const newNodesRaw = rawNodes.filter(n => n && typeof n === "object" && n.id && !existingIds.has(n.id));
  const allEdgesRaw = rawEdges.filter(e => e && typeof e === "object" && e.source && e.target && e.edge_type);

  const FREQ_SCORE = { daily: 100, weekly: 70, "per-phase": 50, "event-driven": 30, once: 10 };

  const computeDerived = (nodeId) => {
    const touching = allEdgesRaw.filter(e => e.source === nodeId || e.target === nodeId);
    const strengths = touching.map(e => typeof e.strength === "number" ? e.strength : 0.5);
    const coupling = strengths.length ? +(strengths.reduce((a, b) => a + b, 0) / strengths.length * 5).toFixed(1) : 1.0;
    const depStrengths = touching.filter(e => e.edge_type === "Dependency").map(e => typeof e.strength === "number" ? e.strength : 0.5);
    const depStr = depStrengths.length ? +(depStrengths.reduce((a, b) => a + b, 0) / depStrengths.length * 5).toFixed(1) : coupling;
    const commFreq = touching.length ? Math.round(touching.reduce((a, e) => a + (FREQ_SCORE[e.frequency] || 30), 0) / touching.length) : 30;
    const volatile = touching.filter(e => e.edge_type === "Temporal" || e.edge_type === "Governance").length;
    const changeProb = touching.length ? Math.min(90, Math.max(20, Math.round((volatile / touching.length) * 90))) : 50;
    return { coupling, depStr, changeProb, commFreq };
  };

  const ORBIT_BY_IMPORTANCE = { high: 1, medium: 2, low: 3 };

  const newNodes = newNodesRaw.slice(0, 12).map(n => ({
    id: n.id,
    category: n.category || "Concept",
    importance: n.importance || "medium",
    orbit: ORBIT_BY_IMPORTANCE[n.importance] || 3,
    source: n.createdBy ? "chat" : "imported",
    createdBy: n.createdBy || null, // 記録した人(チャット由来の場合のみ。ファイル取込ではnull)
    ...computeDerived(n.id),
  }));

  const existingEdgeKeys = new Set((existingGravity?.edges || []).filter(e => e.source && e.target).map(e => `${e.source}|${e.target}|${e.edge_type}`));
  const newEdges = allEdgesRaw.filter(e => !existingEdgeKeys.has(`${e.source}|${e.target}|${e.edge_type}`)).slice(0, 18);

  return {
    nodes: [...existingNodes, ...newNodes],
    edges: [...(existingGravity?.edges || []), ...newEdges],
    drift: existingGravity?.drift || { labels: [], plan: [], actual: [] },
  };
}

// チャット発言から「記憶すべき指示かどうか」を判定し、該当すれば同じ5×5オントロジー
// (buildGravityExtractionPromptと共通のCategory)でNodes・エッジとして構造化するプロンプト。
// ファイル取込とは異なり、判定(intent)を経由してから構造化する点が異なる。
// これはSemantic Spaceへの入力経路の一つとして、今後ここに他の入力手段(Word取込等)も
// 同じ判定→構造化の型でAddしていくことを想定している。
function buildChatMemoryPrompt(existingIds, projectContext) {
  return `You are part of Metis's AI assistant "Metis AI". You decide whether the user's chat message is an instruction that should be saved as project memory. Return JSON only (no preface, explanation or Markdown symbols).

■ intent is one of these 3:
  "remember" = an explicit save instruction such as "remember this", "note this down", "keep this in mind",
               or content worth recording for the project, such as decisions, deadlines and concerns
  "status"   = a request to update the project's state values themselves, such as progress rate or score
               (e.g. "reflect this in the status", "update the progress"; this path is not ready yet)
  "none"     = ordinary questions, chit-chat, anything that need not be saved

■ State of the target project (use as a reference when judging importance):
${projectContext}

Only when intent is "remember", structure nodes/edges with the following rules:
■ Node category: Concept / Organization (people, teams) / Process (work, procedures) / Issue (problems, concerns) / Artifact (deliverables, documents)
■ Edge type (edge_type): Structural/Dependency/Temporal/Governance/Knowledge
■ Importance: high (decisions, deadlines, major risks) / medium (normal work, stakeholders) / low (supplementary mentions)
Existing nodes (reuse, do not duplicate): ${existingIds.join(", ") || "none"}

JSON format to return (only these keys):
{"intent":"remember|status|none",
 "nodes":[{"id":"node name (short noun)","category":"Concept|Organization|Process|Issue|Artifact","importance":"high|medium|low"}],
 "edges":[{"source":"node name","target":"node name","edge_type":"Structural|Dependency|Temporal|Governance|Knowledge","direction":"→|↔","strength":number 0.0-1.0,"frequency":"daily|weekly|per-phase|event-driven|once","label":"verb phrase","note":"grounds (within 12 words)"}]}
When intent is not "remember", nodes/edges may be empty arrays. At most 5 nodes and 6 edges. Write node names in ${aiLang()}.`;
}

// Claude Extraction用の共通システムプロンプト(Excel Edge Ontology準拠、5Category)。
// Ghost CSV/txt取込・新規作成モーダルのファイル取込、両方で同一の抽出仕様を使う。
// projectContext: 対象Projectの状況を要約した文字Column(任意。新規作成時など
// Projectがまだ存在しない場合は省略してよい)。これを渡すことで、AIが
// 「このProjectにとって何が重要か」を踏まえた抽出・重要度判定ができる。
function buildGravityExtractionPrompt(existingIds, projectContext = "") {
  return `You are an AI that extracts nodes and edges for Metis's knowledge graph from project documents (CSV / meeting minutes / WBS / requirements documents, etc.).
Return JSON only (no preface, explanation or Markdown).

${projectContext ? `■ Current state of the target project (use this context to judge what matters for this project):\n${projectContext}\n` : ""}
■ Node category is one of these 5: Concept (abstract concepts) / Organization (people, roles, teams, vendors) / Process (procedures, work, deliverable-producing processes) / Issue (problems, risks, concerns) / Artifact (deliverables, documents, systems)
■ Edge type (edge_type) is one of these 5:
  Structural (belongs to / manages / owns / reports to)
  Dependency (depends on / references / requires / is constrained by)
  Temporal (precedes / follows / triggers / is a completion condition for)
  Governance (approves / decides / delegates / escalates)
  Knowledge (learns from / hands over / uses / derives from / shares)

■ Importance is one of 3 levels: high (decisions, deadlines, major risks, key people, anything tied directly to project success or failure) / medium (normal work, ordinary stakeholders) / low (supplementary, mentioned only once)
  Do not just pick up every word that appears; use "can this be judged important?" in light of the project state above as the selection criterion.

Existing nodes (do not duplicate; reuse them as source/target wherever possible. The core "Project Management" node is shared by all projects, so connect to it with edges whenever the content is related): ${existingIds.join(", ") || "none"}

JSON format to return (only these keys):
{"nodes":[{"id":"node name (short noun, consistent with existing nodes)","category":"Concept|Organization|Process|Issue|Artifact","importance":"high|medium|low"}],
 "edges":[{"source":"node name","target":"node name","edge_type":"Structural|Dependency|Temporal|Governance|Knowledge","direction":"→|↔","strength":number from 0.0 to 1.0,"frequency":"daily|weekly|per-phase|event-driven|once","label":"verb phrase","note":"summary of the grounds (within 12 words)"}]}
Accuracy may be somewhat low. Structure what you can read on a best-effort basis. Limit to at most 12 nodes and 18 edges. If no relations can be read, return empty arrays. Write node names in ${aiLang()}.`;
}

function createEmptyProject(overrides = {}) {
  return {
    id: null, code: "", name: "", owner: "",
    due: "", daysLeft: 0, progress: 0, team: 0,
    score: 0, staticScore: 0, dynamicScore: 0, status: "healthy",
    trend: [0, 0, 0, 0, 0, 0, 0, 0],
    tasks: [],
    static:  { schedule: 0, tasks: 0, risk: 0 },
    dynamic: { stakeholder: 0, team: 0, decision: 0 },
    alerts: [],
    events: [],
    glossary: [],
    stakeholders: [],
    stakeholderNames: {},
    stakeholderChart: null, // null = 未編集(StakeholderView側の固定テンプレートを使用)。編集/CSV取込後は{nodes,edges}が入る。
    gravity: {
      // Sample側のOntologyGraphが常に中心核「Project Management」を持つのと同様、
      // 実ProjectのGravityグラフも必ずこのNodesを起点として持つ。
      nodes: [
        { id: "Project Management", category: "Concept", orbit: 0, coupling: 1.0, depStr: 1.0, changeProb: 30, commFreq: 30, source: "core" },
      ],
      edges: [],
      drift: { labels: [], plan: [], actual: [] },
    },
    isSample: false,
    archived: false,
    ...overrides,
  };
}

const INITIAL_PROJECTS = [
  {
    id: 1, name: "Core System Renewal Phase 2", code: "PRJ-001", isSample: true, archived: false,
    score: 42, staticScore: 35, dynamicScore: 49, status: "critical",
    owner: "Makoto Tanaka", due: "2027-08-31", daysLeft: 113, progress: 38, team: 14,
    trend: [68, 65, 61, 58, 54, 50, 46, 42],
    schedule: { items: [
      { id:"s1", name:"Requirements", kind:"task", phase:"Plan", owner:"Makoto Tanaka", plannedStart:"2027-02-01", plannedEnd:"2027-03-31", baselineStart:"2027-02-01", baselineEnd:"2027-03-15", actualStart:"2027-02-01", actualEnd:"2027-04-07", target:"", progress:100, confidence:1, deps:[] },
      { id:"s2", name:"Basic Design", kind:"task", phase:"Design", owner:"Makoto Tanaka", plannedStart:"2027-04-01", plannedEnd:"2027-05-02", baselineStart:"2027-03-15", baselineEnd:"2027-04-20", actualStart:"2027-04-08", actualEnd:"2027-05-02", target:"", progress:100, confidence:1, deps:["s1"] },
      { id:"s3", name:"CR-041 assessment", kind:"task", phase:"Design", owner:"IT Director", plannedStart:"2027-05-11", plannedEnd:"2027-05-14", baselineStart:"2027-05-11", baselineEnd:"2027-05-14", actualStart:"", actualEnd:"", target:"2027-05-14", progress:0, confidence:0.4, deps:["s2"] },
      { id:"s4", name:"Build: core modules", kind:"task", phase:"Build", owner:"Vendor A", plannedStart:"2027-05-05", plannedEnd:"2027-06-20", baselineStart:"2027-05-01", baselineEnd:"2027-06-15", actualStart:"2027-05-05", actualEnd:"", target:"", progress:10, confidence:0.55, deps:["s2"], buffer:{mode:"days",value:14} },
      { id:"s5", name:"Build: integration", kind:"task", phase:"Build", owner:"Vendor A", plannedStart:"2027-06-21", plannedEnd:"2027-07-31", baselineStart:"2027-06-16", baselineEnd:"2027-07-15", actualStart:"", actualEnd:"", target:"", progress:0, confidence:0.45, deps:["s4","s3"], buffer:{mode:"pct",value:10} },
      { id:"s6", name:"Data migration rehearsal", kind:"task", phase:"Build", owner:"Data team", plannedStart:"2027-07-01", plannedEnd:"2027-07-31", baselineStart:"2027-06-20", baselineEnd:"2027-07-20", actualStart:"", actualEnd:"", target:"", progress:0, confidence:0.5, deps:["s4"], buffer:{mode:"days",value:7} },
      { id:"s7", name:"UAT", kind:"task", phase:"Test", owner:"Makoto Tanaka", plannedStart:"2027-08-01", plannedEnd:"2027-08-25", baselineStart:"2027-07-16", baselineEnd:"2027-08-10", actualStart:"", actualEnd:"", target:"", progress:0, confidence:0.4, deps:["s5","s6"], buffer:{mode:"days",value:10} },
      { id:"s8", name:"Release", kind:"milestone", phase:"Release", owner:"Makoto Tanaka", plannedStart:"2027-08-31", plannedEnd:"2027-08-31", baselineStart:"2027-08-31", baselineEnd:"2027-08-31", actualStart:"", actualEnd:"", target:"2027-08-31", progress:0, confidence:0.35, deps:["s7"] },
    ] },
    tasks: [
      { id:"t1", name:"Requirements", assignee:"Makoto Tanaka",   start:"2027-02-01", end:"2027-03-31", progress:100, status:"done" },
      { id:"t2", name:"Basic Design", assignee:"Makoto Tanaka",   start:"2027-03-15", end:"2027-04-30", progress:100, status:"done" },
      { id:"t3", name:"Build",     assignee:"Vendor A", start:"2027-05-01", end:"2027-07-31", progress:42,  status:"delay" },
      { id:"t4", name:"Test",   assignee:"Makoto Tanaka",   start:"2027-07-15", end:"2027-08-20", progress:0,   status:"pending" },
      { id:"t5", name:"Release", assignee:"Makoto Tanaka",   start:"2027-08-31", end:"2027-08-31", progress:0,   status:"pending" },
    ],
    static:  { schedule: 35, tasks: 40, risk: 28 },
    dynamic: { stakeholder: 55, team: 50, decision: 42 },
    alerts: [
      { level: "critical", axis: "D", text: "Decision-maker absent for 12 days · 7 approvals stuck" },
      { level: "critical", axis: "S", text: "4 spec changes in development without approval" },
      { level: "warn",     axis: "D", text: "Key engineer flight risk (workload over 140%)" },
    ],
    events: [
      { date: "05/08", type: "warn",     text: "Steering committee: 3 absent" },
      { date: "05/06", type: "critical", text: "#CR-041 change request received (not assessed)" },
      { date: "05/03", type: "normal",   text: "Sprint 7 done (61% achieved)" },
    ],
    glossary: [
      { term: "Done", orgDef: "Code merged", projectDef: "UAT approved, deployed to production", divergence: 82 },
      { term: "Approval", orgDef: "Formal agreement by the authority", projectDef: "IT director's Approve click in the system", divergence: 65 },
    ],
    stakeholders: [
      { name: "CTO", role: "Sponsor", status: "active" },
      { name: "IT Director", role: "Approver", status: "inactive", note: "Absent for 12 days" },
      { name: "Vendor A", role: "Development", status: "warn" },
    ],
    gravity: {
      nodes: [
        { id:"Project", coupling:4.1, depStr:3.3, changeProb:55, commFreq:56, orbit:0, category:"Concept" },
        { id:"PM", coupling:3.1, depStr:2.9, changeProb:31, commFreq:79, orbit:1, category:"Organization" },
        { id:"Risk Mgmt", coupling:2.6, depStr:2.1, changeProb:49, commFreq:89, orbit:1, category:"Concept" },
        { id:"Phase", coupling:4.0, depStr:3.6, changeProb:73, commFreq:53, orbit:1, category:"Concept" },
        { id:"PMO", coupling:3.6, depStr:3.1, changeProb:20, commFreq:45, orbit:2, category:"Organization" },
        { id:"Definition of Done", coupling:4.2, depStr:3.6, changeProb:39, commFreq:52, orbit:2, category:"Concept" },
        { id:"Issue Handling", coupling:4.9, depStr:4.2, changeProb:31, commFreq:73, orbit:2, category:"Issue" },
        { id:"Shared Meaning", coupling:2.7, depStr:2.6, changeProb:53, commFreq:30, orbit:2, category:"Concept" },
        { id:"Info Hub", coupling:4.3, depStr:3.9, changeProb:68, commFreq:35, orbit:3, category:"Organization" },
        { id:"Stakeholders", coupling:3.9, depStr:3.8, changeProb:66, commFreq:49, orbit:3, category:"Organization" },
        { id:"Tacit Knowledge", coupling:4.3, depStr:3.5, changeProb:49, commFreq:62, orbit:3, category:"Concept" },
        { id:"Signals", coupling:5.0, depStr:4.9, changeProb:32, commFreq:73, orbit:3, category:"Issue" },
        { id:"Approval Flow", coupling:3.2, depStr:3.0, changeProb:66, commFreq:45, orbit:3, category:"Process" },
        { id:"Key Person", coupling:3.4, depStr:2.9, changeProb:54, commFreq:34, orbit:4, category:"Organization" },
        { id:"Vendor", coupling:4.0, depStr:3.3, changeProb:51, commFreq:45, orbit:4, category:"Organization" },
        { id:"Org Culture", coupling:3.7, depStr:3.2, changeProb:48, commFreq:66, orbit:4, category:"Organization" },
        { id:"WBS", coupling:4.6, depStr:4.4, changeProb:49, commFreq:29, orbit:4, category:"Process" },
        { id:"Change Mgmt", coupling:4.5, depStr:4.0, changeProb:28, commFreq:52, orbit:4, category:"Process" },
        { id:"Explicit Knowledge", coupling:4.8, depStr:4.4, changeProb:60, commFreq:52, orbit:4, category:"Concept" },
        { id:"External Insight", coupling:4.1, depStr:3.6, changeProb:78, commFreq:43, orbit:5, category:"Organization" },
        { id:"Client", coupling:3.2, depStr:2.7, changeProb:53, commFreq:79, orbit:5, category:"Organization" },
        { id:"Vendor Team", coupling:4.7, depStr:4.1, changeProb:48, commFreq:42, orbit:5, category:"Organization" },
        { id:"Escalation", coupling:3.8, depStr:3.1, changeProb:26, commFreq:39, orbit:5, category:"Process" },
        { id:"Reporting", coupling:2.9, depStr:2.4, changeProb:74, commFreq:33, orbit:5, category:"Process" },
        { id:"Meetings", coupling:3.5, depStr:3.2, changeProb:79, commFreq:92, orbit:5, category:"Process" },
        { id:"Report Line", coupling:3.1, depStr:2.8, changeProb:21, commFreq:39, orbit:5, category:"Process" },
        { id:"Scope Creep", coupling:4.2, depStr:3.8, changeProb:54, commFreq:68, orbit:5, category:"Issue" },
        { id:"Unfinished Work", coupling:2.8, depStr:2.5, changeProb:78, commFreq:25, orbit:5, category:"Issue" },
      ],
      edges: [
        { s:0,t:1,w:3.1 },{ s:0,t:2,w:2.6 },{ s:0,t:3,w:4.0 },{ s:0,t:6,w:4.9 },
        { s:1,t:4,w:3.6 },{ s:1,t:8,w:4.3 },{ s:1,t:12,w:3.2 },
        { s:4,t:9,w:3.9 },{ s:6,t:11,w:5.0 },{ s:6,t:25,w:2.9 },
        { s:11,t:23,w:2.9 },{ s:11,t:24,w:3.5 },{ s:16,t:17,w:4.5 },{ s:18,t:7,w:2.7 },
      ],
      drift: {
        labels: ["W1","W2","W3","W4","W5","W6","W7","W8","W9","W10"],
        plan:   [100,90,80,70,60,50,40,30,20,10],
        actual: [100,91,83,75,68,63,58,55,52,50],
      }
    },
    stakeholderNames: { "n1":{name:"Watanabe",isVendor:false}, "n2":{name:"Yamazaki",isVendor:false}, "n3":{name:"Maeda",isVendor:false}, "n4":{name:"Sato",isVendor:true}, "n5":{name:"Saito",isVendor:true}, "n6":{name:"Endo",isVendor:true}, "n7":{name:"Murakami",isVendor:true}, "n8":{name:"Hayashi",isVendor:true}, "n9":{name:"Goto",isVendor:true}, "n10":{name:"Nishimura",isVendor:true}, "n11":{name:"Kobayashi",isVendor:true}, "n12":{name:"Fujii",isVendor:true}, "n13":{name:"Tanaka",isVendor:true}, "n14":{name:"Ota",isVendor:true}, "n15":{name:"Matsumoto",isVendor:true}, "n16":{name:"Yamaguchi",isVendor:true}, "n17":{name:"Sasaki",isVendor:true}, "n18":{name:"Shimizu",isVendor:true}, "n19":{name:"Yamamoto",isVendor:true}, "n20":{name:"Inoue",isVendor:true}, "n21":{name:"Yamada",isVendor:true}, "n22":{name:"Suzuki",isVendor:true}, "n23":{name:"Sakamoto",isVendor:true} },
  },
  {
    id: 2, name: "Customer Data Platform", code: "PRJ-002", isSample: true, archived: false,
    score: 71, staticScore: 72, dynamicScore: 70, status: "warn",
    owner: "Mai Sato", due: "2027-11-30", daysLeft: 204, progress: 52, team: 8,
    trend: [68, 70, 69, 72, 71, 73, 71, 71],
    tasks: [
      { id:"t1", name:"Requirements", assignee:"Mai Sato", start:"2027-03-01", end:"2027-04-30", progress:100, status:"done" },
      { id:"t2", name:"Basic Design", assignee:"Mai Sato", start:"2027-04-15", end:"2027-05-31", progress:100, status:"done" },
      { id:"t3", name:"Build",     assignee:"Vendor C", start:"2027-06-01", end:"2027-09-30", progress:25,  status:"active" },
      { id:"t4", name:"Test",   assignee:"Mai Sato", start:"2027-09-01", end:"2027-10-31", progress:0,   status:"pending" },
      { id:"t5", name:"Release", assignee:"Mai Sato", start:"2027-11-30", end:"2027-11-30", progress:0,   status:"pending" },
    ],
    static:  { schedule: 72, tasks: 75, risk: 65 },
    dynamic: { stakeholder: 80, team: 68, decision: 62 },
    alerts: [
      { level: "warn", axis: "S", text: "External API spec 2 weeks late · 5 dependent tasks affected" },
      { level: "info", axis: "D", text: "Next-phase resources unconfirmed (3 short)" },
    ],
    events: [
      { date: "05/09", type: "warn",   text: "External API spec change notice received" },
      { date: "05/07", type: "normal", text: "Phase 2 kickoff done" },
      { date: "05/05", type: "normal", text: "Weekly sync: no issues" },
    ],
    glossary: [], stakeholders: [
      { name: "CDO", role: "Sponsor", status: "active" },
      { name: "Sales Director", role: "Owner", status: "active" },
    ],
    gravity: {
      nodes: [
        { id:"Project", coupling:2.4, depStr:2.2, changeProb:21, commFreq:58, orbit:0, category:"Concept" },
        { id:"PM", coupling:3.8, depStr:3.7, changeProb:45, commFreq:58, orbit:1, category:"Organization" },
        { id:"Risk Mgmt", coupling:2.0, depStr:1.8, changeProb:44, commFreq:89, orbit:1, category:"Concept" },
        { id:"Phase", coupling:1.8, depStr:1.7, changeProb:66, commFreq:83, orbit:1, category:"Concept" },
        { id:"PMO", coupling:3.3, depStr:2.9, changeProb:41, commFreq:29, orbit:2, category:"Organization" },
        { id:"Definition of Done", coupling:2.5, depStr:2.0, changeProb:44, commFreq:44, orbit:2, category:"Concept" },
        { id:"Issue Handling", coupling:2.4, depStr:2.3, changeProb:77, commFreq:37, orbit:2, category:"Issue" },
        { id:"Shared Meaning", coupling:3.8, depStr:3.5, changeProb:51, commFreq:43, orbit:2, category:"Concept" },
        { id:"Info Hub", coupling:2.1, depStr:2.0, changeProb:85, commFreq:70, orbit:3, category:"Organization" },
        { id:"Stakeholders", coupling:2.4, depStr:1.9, changeProb:64, commFreq:51, orbit:3, category:"Organization" },
        { id:"Tacit Knowledge", coupling:2.6, depStr:2.1, changeProb:51, commFreq:37, orbit:3, category:"Concept" },
        { id:"Signals", coupling:2.4, depStr:2.1, changeProb:83, commFreq:70, orbit:3, category:"Issue" },
        { id:"Approval Flow", coupling:2.4, depStr:2.0, changeProb:58, commFreq:52, orbit:3, category:"Process" },
        { id:"Key Person", coupling:2.1, depStr:1.9, changeProb:61, commFreq:58, orbit:4, category:"Organization" },
        { id:"Vendor", coupling:2.0, depStr:1.9, changeProb:53, commFreq:28, orbit:4, category:"Organization" },
        { id:"Org Culture", coupling:1.9, depStr:1.6, changeProb:80, commFreq:66, orbit:4, category:"Organization" },
        { id:"WBS", coupling:3.2, depStr:2.9, changeProb:84, commFreq:64, orbit:4, category:"Process" },
        { id:"Change Mgmt", coupling:3.7, depStr:3.2, changeProb:38, commFreq:31, orbit:4, category:"Process" },
        { id:"Explicit Knowledge", coupling:2.8, depStr:2.5, changeProb:36, commFreq:36, orbit:4, category:"Concept" },
        { id:"External Insight", coupling:2.2, depStr:2.0, changeProb:55, commFreq:84, orbit:5, category:"Organization" },
        { id:"Client", coupling:2.7, depStr:2.3, changeProb:68, commFreq:93, orbit:5, category:"Organization" },
        { id:"Vendor Team", coupling:3.2, depStr:3.0, changeProb:83, commFreq:25, orbit:5, category:"Organization" },
        { id:"Escalation", coupling:3.7, depStr:3.3, changeProb:78, commFreq:63, orbit:5, category:"Process" },
        { id:"Reporting", coupling:3.1, depStr:2.8, changeProb:57, commFreq:26, orbit:5, category:"Process" },
        { id:"Meetings", coupling:1.9, depStr:1.7, changeProb:61, commFreq:56, orbit:5, category:"Process" },
        { id:"Report Line", coupling:2.5, depStr:2.4, changeProb:39, commFreq:82, orbit:5, category:"Process" },
        { id:"Scope Creep", coupling:3.2, depStr:2.9, changeProb:64, commFreq:86, orbit:5, category:"Issue" },
        { id:"Unfinished Work", coupling:1.9, depStr:1.7, changeProb:56, commFreq:64, orbit:5, category:"Issue" },
      ],
      edges: [
        { s:0,t:1,w:3.8 },{ s:0,t:2,w:2.0 },{ s:1,t:4,w:3.3 },{ s:1,t:12,w:2.4 },
        { s:4,t:9,w:2.4 },{ s:6,t:11,w:2.4 },{ s:7,t:10,w:2.6 },
        { s:16,t:17,w:3.7 },{ s:17,t:21,w:3.2 },{ s:22,t:23,w:3.1 },
      ],
      drift: {
        labels: ["W1","W2","W3","W4","W5","W6","W7","W8"],
        plan:   [100,88,76,64,52,40,28,16],
        actual: [100,89,78,67,56,45,35,26],
      }
    },
    stakeholderNames: { "n1":{name:"Abe",isVendor:false}, "n2":{name:"Endo",isVendor:false}, "n3":{name:"Maeda",isVendor:false}, "n4":{name:"Sasaki",isVendor:true}, "n5":{name:"Ishikawa",isVendor:true}, "n6":{name:"Tanaka",isVendor:true}, "n7":{name:"Fujita",isVendor:true}, "n8":{name:"Goto",isVendor:true}, "n9":{name:"Takahashi",isVendor:true}, "n10":{name:"Fukuda",isVendor:true}, "n11":{name:"Yamazaki",isVendor:true}, "n12":{name:"Inoue",isVendor:true}, "n13":{name:"Aoki",isVendor:true}, "n14":{name:"Murakami",isVendor:true}, "n15":{name:"Kobayashi",isVendor:true}, "n16":{name:"Kondo",isVendor:true}, "n17":{name:"Kimura",isVendor:true}, "n18":{name:"Hayashi",isVendor:true}, "n19":{name:"Yamada",isVendor:true}, "n20":{name:"Yamamoto",isVendor:true}, "n21":{name:"Sato",isVendor:true}, "n22":{name:"Yamaguchi",isVendor:true}, "n23":{name:"Nakamura",isVendor:true} },
  },
  {
    id: 3, name: "AI Assistant Rollout", code: "PRJ-003", isSample: true, archived: false,
    score: 88, staticScore: 90, dynamicScore: 86, status: "healthy",
    owner: "Takashi Kimura", due: "2027-07-15", daysLeft: 66, progress: 78, team: 5,
    trend: [78, 80, 82, 83, 85, 86, 88, 88],
    tasks: [
      { id:"t1", name:"Requirements", assignee:"Takashi Kimura", start:"2027-01-15", end:"2027-02-28", progress:100, status:"done" },
      { id:"t2", name:"Basic Design", assignee:"Takashi Kimura", start:"2027-03-01", end:"2027-03-31", progress:100, status:"done" },
      { id:"t3", name:"Build",     assignee:"Takashi Kimura", start:"2027-04-01", end:"2027-06-15", progress:97,  status:"active" },
      { id:"t4", name:"Test",   assignee:"HR Director",  start:"2027-06-15", end:"2027-07-05", progress:20,  status:"active" },
      { id:"t5", name:"Release", assignee:"Takashi Kimura", start:"2027-07-15", end:"2027-07-15", progress:0,   status:"pending" },
    ],
    static:  { schedule: 90, tasks: 92, risk: 88 },
    dynamic: { stakeholder: 92, team: 86, decision: 80 },
    alerts: [{ level: "info", axis: "S", text: "UAT starts in 10 days · final check of test scenarios recommended" }],
    events: [
      { date: "05/09", type: "normal", text: "Production environment built" },
      { date: "05/07", type: "normal", text: "Security review approved" },
      { date: "05/05", type: "normal", text: "Pilot test passed" },
    ],
    glossary: [], stakeholders: [
      { name: "CISO", role: "Approver", status: "active" },
      { name: "HR Director", role: "Owner", status: "active" },
    ],
    gravity: {
      nodes: [
        { id:"Project", coupling:1.7, depStr:1.4, changeProb:43, commFreq:26, orbit:0, category:"Concept" },
        { id:"PM", coupling:1.9, depStr:1.8, changeProb:63, commFreq:84, orbit:1, category:"Organization" },
        { id:"Risk Mgmt", coupling:1.2, depStr:1.2, changeProb:35, commFreq:42, orbit:1, category:"Concept" },
        { id:"Phase", coupling:2.1, depStr:1.9, changeProb:61, commFreq:80, orbit:1, category:"Concept" },
        { id:"PMO", coupling:1.3, depStr:1.1, changeProb:79, commFreq:68, orbit:2, category:"Organization" },
        { id:"Definition of Done", coupling:1.1, depStr:1.1, changeProb:51, commFreq:81, orbit:2, category:"Concept" },
        { id:"Issue Handling", coupling:2.6, depStr:2.2, changeProb:21, commFreq:55, orbit:2, category:"Issue" },
        { id:"Shared Meaning", coupling:2.8, depStr:2.6, changeProb:78, commFreq:92, orbit:2, category:"Concept" },
        { id:"Info Hub", coupling:1.0, depStr:0.9, changeProb:68, commFreq:90, orbit:3, category:"Organization" },
        { id:"Stakeholders", coupling:1.7, depStr:1.5, changeProb:82, commFreq:43, orbit:3, category:"Organization" },
        { id:"Tacit Knowledge", coupling:1.7, depStr:1.4, changeProb:74, commFreq:64, orbit:3, category:"Concept" },
        { id:"Signals", coupling:2.3, depStr:2.1, changeProb:37, commFreq:38, orbit:3, category:"Issue" },
        { id:"Approval Flow", coupling:2.0, depStr:1.6, changeProb:56, commFreq:68, orbit:3, category:"Process" },
        { id:"Key Person", coupling:2.3, depStr:2.3, changeProb:66, commFreq:90, orbit:4, category:"Organization" },
        { id:"Vendor", coupling:1.0, depStr:0.9, changeProb:65, commFreq:66, orbit:4, category:"Organization" },
        { id:"Org Culture", coupling:2.1, depStr:1.9, changeProb:40, commFreq:69, orbit:4, category:"Organization" },
        { id:"WBS", coupling:1.6, depStr:1.4, changeProb:62, commFreq:77, orbit:4, category:"Process" },
        { id:"Change Mgmt", coupling:1.9, depStr:1.8, changeProb:75, commFreq:53, orbit:4, category:"Process" },
        { id:"Explicit Knowledge", coupling:2.7, depStr:2.6, changeProb:24, commFreq:31, orbit:4, category:"Concept" },
        { id:"External Insight", coupling:1.6, depStr:1.4, changeProb:77, commFreq:61, orbit:5, category:"Organization" },
        { id:"Client", coupling:1.1, depStr:0.9, changeProb:59, commFreq:43, orbit:5, category:"Organization" },
        { id:"Vendor Team", coupling:1.1, depStr:1.0, changeProb:45, commFreq:53, orbit:5, category:"Organization" },
        { id:"Escalation", coupling:2.3, depStr:2.0, changeProb:80, commFreq:42, orbit:5, category:"Process" },
        { id:"Reporting", coupling:2.2, depStr:1.8, changeProb:85, commFreq:42, orbit:5, category:"Process" },
        { id:"Meetings", coupling:2.3, depStr:2.2, changeProb:81, commFreq:63, orbit:5, category:"Process" },
        { id:"Report Line", coupling:2.2, depStr:2.0, changeProb:31, commFreq:61, orbit:5, category:"Process" },
        { id:"Scope Creep", coupling:2.0, depStr:1.8, changeProb:76, commFreq:49, orbit:5, category:"Issue" },
        { id:"Unfinished Work", coupling:1.5, depStr:1.2, changeProb:61, commFreq:46, orbit:5, category:"Issue" },
      ],
      edges: [
        { s:0,t:1,w:1.9 },{ s:0,t:3,w:2.1 },{ s:1,t:4,w:1.3 },{ s:1,t:12,w:2.0 },
        { s:6,t:11,w:2.3 },{ s:7,t:10,w:1.7 },{ s:12,t:5,w:1.1 },
        { s:16,t:17,w:1.9 },{ s:18,t:7,w:2.8 },
      ],
      drift: {
        labels: ["W1","W2","W3","W4","W5","W6","W7","W8"],
        plan:   [100,86,72,58,44,30,16,5],
        actual: [100,85,71,57,43,29,15,4],
      }
    },
    stakeholderNames: { "n1":{name:"Ito",isVendor:false}, "n2":{name:"Takahashi",isVendor:false}, "n3":{name:"Aoki",isVendor:false}, "n4":{name:"Nakajima",isVendor:true}, "n5":{name:"Yamaguchi",isVendor:true}, "n6":{name:"Suzuki",isVendor:true}, "n7":{name:"Kimura",isVendor:true}, "n8":{name:"Murakami",isVendor:true}, "n9":{name:"Inoue",isVendor:true}, "n10":{name:"Ikeda",isVendor:true}, "n11":{name:"Yamamoto",isVendor:true}, "n12":{name:"Kobayashi",isVendor:true}, "n13":{name:"Nakamura",isVendor:true}, "n14":{name:"Nishimura",isVendor:true}, "n15":{name:"Fujii",isVendor:true}, "n16":{name:"Okada",isVendor:true}, "n17":{name:"Abe",isVendor:true}, "n18":{name:"Goto",isVendor:true}, "n19":{name:"Sasaki",isVendor:true}, "n20":{name:"Shimizu",isVendor:true}, "n21":{name:"Watanabe",isVendor:true}, "n22":{name:"Kondo",isVendor:true}, "n23":{name:"Yamada",isVendor:true} },
  },
];

const STATUS = {
  critical: { label: "Action needed", color: C.critical, bg: "#FDE7E4", border: "#F6CBC5" },
  warn:     { label: "Caution",   color: C.warning,  bg: "#FFF1D6", border: "#F5DDA6" },
  healthy:  { label: "Healthy",   color: C.thing,    bg: "#E4EBFD", border: "#BFE5D2" },
};
const AXIS = {
  S: { label: "Static",  color: "#40A1FF", bg: "#E3F1FF" },
  D: { label: "Dynamic", color: "#7AF4C1", bg: "#E3FBF1" },
};

function Sparkline({ data, color, w = 80, h = 28 }) {
  const max = Math.max(...data), min = Math.min(...data);
  const range = max - min || 1;
  const pts = data.map((v, i) =>
    `${(i / (data.length - 1)) * w},${h - ((v - min) / range) * (h - 6) - 3}`
  ).join(" ");
  const [lx, ly] = pts.split(" ").pop().split(",");
  return (
    <svg width={w} height={h} style={{ display: "block", overflow: "visible" }}>
      <polyline points={pts} fill="none" stroke={color} strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" opacity={0.85} />
      <circle cx={lx} cy={ly} r={2.5} fill={color} />
    </svg>
  );
}

function ScoreRing({ value, size = 60, color, sublabel, textColor, displayValue }) {
  const r = (size - 10) / 2;
  const circ = 2 * Math.PI * r;
  const dash = (value / 100) * circ;
  const shown = displayValue !== undefined ? displayValue : value;
  return (
    <div style={{ position: "relative", width: size, height: size, flexShrink: 0 }}>
      <svg width={size} height={size} style={{ transform: "rotate(-90deg)" }}>
        <circle cx={size/2} cy={size/2} r={r} fill="none" stroke={NX.canvas} strokeWidth={7} />
        <circle cx={size/2} cy={size/2} r={r} fill="none" stroke={color} strokeWidth={7}
          strokeDasharray={`${dash} ${circ - dash}`} strokeLinecap="round"
          style={{ transition: "stroke-dasharray 0.8s ease" }} />
      </svg>
      <div style={{ position: "absolute", inset: 0, display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center" }}>
        <span style={{ fontSize: size * 0.27, fontWeight: 700, color: textColor || C.textMid, lineHeight: 1, fontFamily: FONT }}>{shown}</span>
        {sublabel && <span style={{ fontSize: 10, color: C.textWeak, marginTop: 1 }}>{sublabel}</span>}
      </div>
    </div>
  );
}

function Bar({ value, color, height = 4 }) {
  return (
    <div style={{ height, background: NX.canvas, borderRadius: 99, overflow: "hidden" }}>
      <div style={{ height: "100%", width: `${value}%`, background: color, borderRadius: 99, transition: "width 0.8s ease" }} />
    </div>
  );
}

function AxisBlock({ axis, scores, items }) {
  const ax = AXIS[axis];
  const safeScores = scores || {};
  const vals = Object.values(safeScores);
  const avg = vals.length ? Math.round(vals.reduce((a, v) => a + v, 0) / vals.length) : 0;
  return (
    <div style={{ flex: 1, background: NX.card, border: `1px solid ${NX.line}`, borderRadius: 24, padding: "22px 26px", fontFamily: FONT }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 18 }}>
        <div>
          <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 4 }}>
            <span style={{ width: 10, height: 10, borderRadius: 999, background: ax.color }} />
            <span style={{ fontSize: 17, fontWeight: 700, color: NX.text }}>{axis === "S" ? "Static axis" : "Dynamic axis"}</span>
          </div>
          <div style={{ fontSize: 13, color: NX.sub }}>{axis === "S" ? "Planning & control" : "Organization & people"}</div>
        </div>
        <ScoreRing value={avg} displayValue={to10(avg)} size={60} color={ax.color} textColor={NX.text} />
      </div>
      <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
        {items.map((item, i) => {
          const v = safeScores[item.key] || 0;
          return (
            <div key={i}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", marginBottom: 6 }}>
                <span style={{ fontSize: 14, color: NX.sub, fontWeight: 500 }}>{item.label}</span>
                <span style={{ fontSize: 14, fontWeight: 700, color: NX.text }}>{to10(v)}</span>
              </div>
              <Bar value={v} color={ax.color} height={8} />
            </div>
          );
        })}
      </div>
    </div>
  );
}

// ── オントロジーグラフ（同心円軌道） ──
const ONT_CATS = [
  { id:"concept",  label:"Concept",      color:"#802ADC" },
  { id:"org",      label:"Organization", color:"#F59A5B" },
  { id:"proc",     label:"Process",      color:"#2B8CF0" },
  { id:"issue",    label:"Issue",        color:"#E5568A" },
  { id:"artifact", label:"Artifact",     color:"#22A06B" },
];
const ONT_NODES = [
  // orbit 0 — 中心核
  { id:"pm_core",   label:"Project Management",              abbr:"PM", cat:"concept", orbit:0, core:true },
  // orbit 1 — Concept コアNodes
  { id:"baseline",  label:"Baseline",                          abbr:"BA", cat:"concept", orbit:1, core:true },
  { id:"req_def",   label:"Requirements",                              abbr:"RE", cat:"concept", orbit:1, core:true },
  { id:"plan4plan", label:"Plan for Plan",                abbr:"P4P", cat:"concept", orbit:1, core:true },
  { id:"pj_design", label:"Project Design",                      abbr:"PD", cat:"concept", orbit:1, core:true },
  { id:"knw_mgmt",  label:"Knowledge Mgmt",                abbr:"KM", cat:"concept", orbit:1, core:true },
  { id:"risk_mgmt", label:"Risk Management",                  abbr:"RM", cat:"concept", orbit:1, core:true },
  { id:"chg_mgmt",  label:"Change Mgmt",                              abbr:"CM", cat:"concept", orbit:1, core:true },
  { id:"gov",       label:"Governance",                            abbr:"GO", cat:"concept", orbit:1, core:true },
  // orbit 1 — Org コアNodes
  { id:"raci",      label:"RACI Chart",                          abbr:"RA", cat:"org",     orbit:1, core:true },
  { id:"dec_maker", label:"Decision Maker",                            abbr:"DM", cat:"org",     orbit:1, core:true },
  { id:"dec_path",  label:"Decision Path",                          abbr:"DP", cat:"org",     orbit:1, core:true },
  { id:"approval",  label:"Approval Authority",                              abbr:"Approval", cat:"org",     orbit:1, core:true },
  // orbit 1 — People コアNodes
  { id:"pm_role",   label:"Project Manager",              abbr:"PM", cat:"org",  orbit:1, core:true },
  { id:"keyman",    label:"Key Person",                              abbr:"KP", cat:"org",  orbit:1, core:true },
  // orbit 2 — Process コアNodes
  { id:"wbs",       label:"WBS",                                   abbr:"WB", cat:"proc",    orbit:2, core:true },
  { id:"crit_path", label:"Critical Path",                    abbr:"CP", cat:"proc",    orbit:2, core:true },
  { id:"phase_gate",label:"Phase Gate",                      abbr:"FG", cat:"proc",    orbit:2, core:true },
  { id:"accept",    label:"Acceptance Criteria",                              abbr:"AC", cat:"proc",    orbit:2, core:true },
  { id:"prereq",    label:"Assumptions",                              abbr:"AS", cat:"proc",    orbit:2, core:true },
  { id:"constraint",label:"Constraints",                              abbr:"CO", cat:"proc",    orbit:2, core:true },
  // orbit 2 — Signal コアNodes
  { id:"scope_cr",  label:"Scope Creep",                    abbr:"SC", cat:"issue",  orbit:2, core:true },
  { id:"req_chg",   label:"Requirement Change",                              abbr:"RC", cat:"issue",  orbit:2, core:true },
  { id:"conflict",  label:"Conflict",                          abbr:"CO", cat:"issue",  orbit:2, core:true },
  { id:"escal",     label:"Escalation",                      abbr:"ES", cat:"issue",  orbit:2, core:true },
  // orbit 2 — Concept コア続き
  { id:"tacit",     label:"Tacit Knowledge",                                abbr:"TK", cat:"concept", orbit:2, core:true },
  // orbit 2 — Deliverable コアNodes
  { id:"charter",   label:"Project Charter",                      abbr:"PC", cat:"artifact", orbit:2, core:true },
  { id:"roadmap",   label:"Roadmap",                          abbr:"RO", cat:"artifact", orbit:2, core:true },
  { id:"milestone", label:"Milestone",                        abbr:"MS", cat:"artifact", orbit:2, core:true },
  // orbit 3 — Concept サテライト
  { id:"formal",    label:"Explicit Knowledge",                                abbr:"EK", cat:"concept", orbit:3 },
  { id:"chng_mgmt2",label:"Change Management",                  abbr:"CM", cat:"concept", orbit:3 },
  { id:"tailoring", label:"Tailoring",                          abbr:"TA", cat:"concept", orbit:3 },
  { id:"agile",     label:"Agile",                            abbr:"AG", cat:"concept", orbit:3 },
  { id:"waterfall", label:"Waterfall",                    abbr:"WF", cat:"concept", orbit:3 },
  { id:"prog_mgmt", label:"Program Mgmt",                abbr:"PG", cat:"concept", orbit:3 },
  { id:"sys_anal",  label:"Systems Analysis",                          abbr:"SA", cat:"concept", orbit:3 },
  { id:"six_sigma", label:"Six Sigma",                        abbr:"6σ", cat:"concept", orbit:3 },
  { id:"pj_scope",  label:"Project Scope",                abbr:"PS", cat:"concept", orbit:3 },
  // orbit 3 — Org サテライト
  { id:"steer_co",  label:"Steering Committee",                abbr:"SC", cat:"org",     orbit:3 },
  { id:"coe",       label:"Center of Excellence",          abbr:"Co", cat:"org",     orbit:3 },
  { id:"team_char", label:"Team Charter",                            abbr:"TM", cat:"org",     orbit:3 },
  { id:"res_mgmt",  label:"Resource Mgmt",                              abbr:"RM", cat:"org",     orbit:3 },
  { id:"vendor",    label:"Vendor",                              abbr:"VE", cat:"org",     orbit:3 },
  { id:"sh_mgmt",   label:"Stakeholder Mgmt",                  abbr:"SH", cat:"org",     orbit:3 },
  // orbit 3 — People サテライト
  { id:"po",        label:"Project Owner",                abbr:"PO", cat:"org",  orbit:3 },
  { id:"coaching",  label:"Coaching",                            abbr:"CO", cat:"org",  orbit:3 },
  { id:"mentoring", label:"Mentoring",                          abbr:"ME", cat:"org",  orbit:3 },
  // orbit 3 — Process サテライト
  { id:"sch_mgmt",  label:"Schedule Mgmt",                      abbr:"SM", cat:"proc",    orbit:3 },
  { id:"sco_mgmt",  label:"Scope Mgmt",                          abbr:"SM", cat:"proc",    orbit:3 },
  { id:"risk_plan", label:"Risk Mgmt",                            abbr:"RM", cat:"proc",    orbit:3 },
  { id:"comm_mgmt", label:"Communication Mgmt",                abbr:"CM", cat:"proc",    orbit:3 },
  { id:"review",    label:"Review",                              abbr:"RE", cat:"proc",    orbit:3 },
  { id:"inspect",   label:"Acceptance Test",                                  abbr:"Acceptance Test", cat:"proc",    orbit:3 },
  { id:"walkthru",  label:"Walkthrough",                        abbr:"WK", cat:"proc",    orbit:3 },
  { id:"retro",     label:"Retrospective",                          abbr:"RE", cat:"proc",    orbit:3 },
  { id:"coord_mtg", label:"Coordination Meeting",                              abbr:"CM", cat:"proc",    orbit:3 },
  { id:"quality",   label:"Quality Mgmt",                              abbr:"QM", cat:"proc",    orbit:3 },
  { id:"scrum",     label:"Scrum",                              abbr:"SC", cat:"proc",    orbit:3 },
  { id:"sprint",    label:"Sprint",                            abbr:"SP", cat:"proc",    orbit:3 },
  { id:"iter",      label:"Iteration",                        abbr:"IT", cat:"proc",    orbit:3 },
  { id:"timebox",   label:"Timebox",                        abbr:"TB", cat:"proc",    orbit:3 },
  { id:"kanban",    label:"Kanban",                          abbr:"KA", cat:"proc",    orbit:3 },
  { id:"pred",      label:"Predecessor",                              abbr:"PR", cat:"proc",    orbit:3 },
  { id:"exit_crit", label:"Exit Criteria",                        abbr:"EX", cat:"proc",    orbit:3 },
  // orbit 4 — Signal サテライト
  { id:"trigger",   label:"Trigger Condition",                          abbr:"TR", cat:"issue",  orbit:4 },
  { id:"stretch",   label:"Stretching",                        abbr:"ST", cat:"issue",  orbit:4 },
  { id:"appr_flow", label:"Approval Flow",                            abbr:"AF", cat:"issue",  orbit:4 },
  { id:"info_scat", label:"Info Dispersion",                              abbr:"ID", cat:"issue",  orbit:4 },
  { id:"conting",   label:"Contingency Plan",              abbr:"CT", cat:"issue",  orbit:4 },
  { id:"risk_log",  label:"Risk Log",                          abbr:"RL", cat:"issue",  orbit:4 },
  { id:"issue_log", label:"Issue Log",                              abbr:"IL", cat:"issue",  orbit:4 },
  { id:"progress",  label:"Progress Report",                              abbr:"PR", cat:"issue",  orbit:4 },
  { id:"evm",       label:"EVM (Earned Value Mgmt)", abbr:"EV", cat:"issue",  orbit:4 },
  { id:"variance",  label:"Variance Analysis",                              abbr:"VA", cat:"issue",  orbit:4 },
  { id:"workload",  label:"Work Effort",                              abbr:"WE", cat:"issue",  orbit:4 },
  // orbit 5 — Deliverable サテライト（最外縁）
  { id:"deliverable",label:"Deliverable",                              abbr:"DE", cat:"artifact", orbit:5 },
  { id:"spec",      label:"Specification",                                abbr:"SP", cat:"artifact", orbit:5 },
  { id:"gantt",     label:"Gantt Chart",                        abbr:"GC", cat:"artifact", orbit:5 },
  { id:"taskboard", label:"Task Board",                        abbr:"TB", cat:"artifact", orbit:5 },
  { id:"req_doc",   label:"Requirements Doc",                            abbr:"RD", cat:"artifact", orbit:5 },
  { id:"pj_plan",   label:"Project Plan",                    abbr:"PP", cat:"artifact", orbit:5 },
  { id:"backlog",   label:"Backlog",                            abbr:"BL", cat:"artifact", orbit:5 },
  { id:"benchmark", label:"Benchmark",                          abbr:"BM", cat:"artifact", orbit:5 },
  { id:"leadtime",  label:"Lead Time",                          abbr:"LT", cat:"artifact", orbit:5 },
];
const ONT_EDGES = [
  ["pm_core","baseline"],["pm_core","req_def"],["pm_core","plan4plan"],
  ["pm_core","gov"],["pm_core","chg_mgmt"],["pm_core","risk_mgmt"],
  ["pm_core","pm_role"],["pm_core","raci"],
  ["pm_role","keyman"],["pm_role","po"],["pm_role","dec_maker"],
  ["dec_maker","dec_path"],["dec_path","approval"],["approval","appr_flow"],
  ["raci","steer_co"],["raci","sh_mgmt"],
  ["baseline","wbs"],["baseline","milestone"],["baseline","scope_cr"],
  ["req_def","req_chg"],["req_def","req_doc"],["req_def","accept"],
  ["plan4plan","phase_gate"],["plan4plan","prereq"],["plan4plan","constraint"],
  ["chg_mgmt","req_chg"],["chg_mgmt","scope_cr"],
  ["gov","steer_co"],["gov","dec_path"],
  ["risk_mgmt","risk_log"],["risk_mgmt","conting"],["risk_mgmt","trigger"],
  ["knw_mgmt","tacit"],["tacit","formal"],
  ["wbs","crit_path"],["crit_path","milestone"],["milestone","roadmap"],
  ["phase_gate","exit_crit"],["phase_gate","inspect"],
  ["escal","conflict"],["conflict","coord_mtg"],
  ["evm","variance"],["evm","progress"],
  ["charter","pm_role"],["charter","roadmap"],
  ["keyman","issue_log"],["keyman","info_scat"],
  ["scrum","sprint"],["sprint","backlog"],["sprint","retro"],
];
const ONT_CAT_COLOR = Object.fromEntries(ONT_CATS.map(c=>[c.id,c.color]));
const ONT_ORBIT_R = [0, 0.13, 0.26, 0.40, 0.50];

// ONT_NODES/ONT_EDGES(固定84Nodesの参考オントロジー)を、ProjectGravityGraphが扱える形へ変換する。
// coupling(結合度)の実データが無いため、そのNodesに繋がるエッジ数を簡易的な代理指標として使う。
const ONT_CAT_ID_TO_CATEGORY = { concept: "Concept", org: "Organization", proc: "Process", issue: "Issue", artifact: "Artifact" };
// 各Nodesの Static / Dynamic Category(カテゴリ一括ではなく、Nodes単位のMeaningで判断したもの)。
// 「計画・定義・構造として決まっているもの」→static、「関係性・In progressの状態・変化し続けるもの」→dynamic。
// pm_core(中心核)はどちらにも属さず常に中心に固定されるため、ここには含めない。
const NODE_ZONE = {
  // Concept
  baseline: "static", req_def: "static", plan4plan: "static", pj_design: "static",
  gov: "static", formal: "static", waterfall: "static", prog_mgmt: "static",
  sys_anal: "static", six_sigma: "static", pj_scope: "static",
  knw_mgmt: "dynamic", risk_mgmt: "dynamic", chg_mgmt: "dynamic", tacit: "dynamic",
  chng_mgmt2: "dynamic", tailoring: "dynamic", agile: "dynamic",
  // Organization
  raci: "static", dec_maker: "static", dec_path: "static", approval: "static",
  pm_role: "static", steer_co: "static", coe: "static", team_char: "static", po: "static",
  keyman: "dynamic", res_mgmt: "dynamic", vendor: "dynamic", sh_mgmt: "dynamic",
  coaching: "dynamic", mentoring: "dynamic",
  // Process
  wbs: "static", crit_path: "static", phase_gate: "static", accept: "static",
  prereq: "static", constraint: "static", scrum: "static", timebox: "static",
  kanban: "static", pred: "static", exit_crit: "static",
  sch_mgmt: "dynamic", sco_mgmt: "dynamic", risk_plan: "dynamic", comm_mgmt: "dynamic",
  review: "dynamic", inspect: "dynamic", walkthru: "dynamic", retro: "dynamic",
  coord_mtg: "dynamic", quality: "dynamic", sprint: "dynamic", iter: "dynamic",
  // Issue
  trigger: "static", appr_flow: "static", conting: "static",
  scope_cr: "dynamic", req_chg: "dynamic", conflict: "dynamic", escal: "dynamic",
  stretch: "dynamic", info_scat: "dynamic", risk_log: "dynamic", issue_log: "dynamic",
  progress: "dynamic", evm: "dynamic", variance: "dynamic", workload: "dynamic",
  // Artifact
  charter: "static", roadmap: "static", milestone: "static", deliverable: "static",
  spec: "static", gantt: "static", req_doc: "static", pj_plan: "static", benchmark: "static",
  taskboard: "dynamic", backlog: "dynamic", leadtime: "dynamic",
};

const ONT_GRAVITY_NODES = ONT_NODES.map(n => {
  const edgeCount = ONT_EDGES.filter(([a, b]) => a === n.id || b === n.id).length;
  return {
    id: n.id,
    label: (n.label || "").replace(/\n/g, ""),
    abbr: n.abbr || (n.label || "").replace(/\n/g, "").slice(0, 2),
    category: ONT_CAT_ID_TO_CATEGORY[n.cat] || "Concept",
    orbit: n.orbit,
    coupling: n.core ? 5.0 : Math.min(5.5, 1 + edgeCount * 0.4),
  };
});
const ONT_GRAVITY_EDGES = ONT_EDGES.map(([source, target]) => ({ source, target, strength: 0.6 }));
const GLOSSARY_NODE_CAT = (() => {
  // Glossary term -> one of the 5 core node groups (inferred from what the term denotes)
  const g = {
    Concept: ["Project", "Project Scope", "Scope", "Upstream Design", "Conditional Completion", "Project Design", "Project Life Cycle", "Project Phase", "Activity Duration", "Activity Duration Estimates", "Duration", "Predecessor", "Start Date", "Finish Date", "Schedule Performance Index", "Preparation Phase", "Phase Zero", "Cost Performance Index", "Actual Cost", "Activity Cost", "Basis of Estimates", "Estimate at Completion", "Budget at Completion", "Estimate to Complete", "Business Value", "Reliability", "Process", "Process Approach", "Critical Thinking", "Critical Analysis", "Interpersonal Skills", "Resource", "Systems Thinking", "Six Sigma", "Emotional Intelligence", "Value Delivery System", "Practice", "Just-in-Time", "Lean Production", "Procurement Strategy", "Tool", "Risk Appetite", "Tacit Knowledge", "Explicit Knowledge", "Knowledge Areas", "Formal Authority", "Expert Authority", "Project Management Body of Knowledge", "Lessons Learned", "Benefit", "Benchmark", "Pre-Agreement", "Agile", "Development Approach", "Predictive Development Approach", "Incremental Development Approach", "Hybrid Approach", "Adaptive Development Approach", "Adaptive Life Cycle", "Flow", "Flowchart", "Planned Value", "Velocity", "Work Effort", "Work Performance Information", "Lead", "Earned Value"],
    Artifact: ["Project Charter", "Project Management Plan", "WBS (Work Breakdown Structure)", "WBS Dictionary", "Work Package", "Project Scope Statement", "Output", "Result", "Product", "Deliverable", "Acceptance Criteria", "Requirement", "Requirements Traceability Matrix", "Requirements Documentation", "Requirements Management Plan", "Epic", "User Story", "Product Backlog", "Backlog", "Scope Statement", "Scope Baseline", "Scope Management Plan", "Product Scope", "Project Blueprint", "Schedule Baseline", "Project Schedule", "Project Schedule Network Diagram", "Activity Attributes", "Milestone", "Milestone Chart", "Roadmap", "Release Plan", "Schedule Management Plan", "Schedule Model", "Gantt Chart", "Exit Criteria", "Cost Baseline", "Cost Management Plan", "Cost Estimate", "Performance Measurement Baseline", "Quality Report", "Quality Policy", "Affinity Diagram", "Specification", "Quality Management Plan", "Quality Metrics", "Quality Requirement", "Team Charter", "Ground Rules", "Model", "Resource Calendar", "Resource Management Plan", "Kanban Board", "Cost-Reimbursable Contract", "Time and Material Contract", "Business Case", "Procurement Documents", "Procurement Management Plan", "Request for Proposal", "Risk Register", "Risk Log", "Risk Management Plan", "Risk Response Plan", "Risk Breakdown Structure", "Probability and Impact Matrix", "Cause-and-Effect Diagram", "Communications Management Plan", "Information Radiator", "Progress Report", "Dashboard", "Task Board", "Issue Log", "Project Documents", "Project Management Information System", "Configuration Management Plan", "Stakeholder Engagement Plan", "ADKAR Model", "Strategic Plan", "Stakeholder Engagement Assessment Matrix", "Lessons Learned Register", "Lessons Learned Repository", "Benefits Management Plan", "Change Management Plan", "Change Request", "Change Log", "Project Plan", "Increment", "Iteration Backlog", "Story Points", "Story Map", "Prototype", "Prompt List", "Baseline", "Feature", "Dual Concern Model", "Statement of Work", "Artifact", "Burnup Chart", "Burndown Chart", "Plan for Plan"],
    Process: ["Acceptance", "Decomposition", "Business Analysis", "Scope Definition", "Scope Management", "Product Analysis", "Requirements Definition", "Phase Gate", "Initiating", "Activity", "Critical Path", "Schedule Compression", "Timebox", "Timeboxed Scheduling", "On-Demand Scheduling", "Release", "Iteration", "Sprint", "Critical Path Method", "Kickoff Meeting", "Process Gate", "Stretching", "EVM (Earned Value Management)", "Earned Value Analysis", "Analogous Estimating", "Bottom-Up Estimating", "Reserve Analysis", "Cost-Benefit Analysis", "Value Engineering", "Parametric Estimating", "Three-Point Estimating", "Variance Analysis", "Quality Control", "Inspection", "Verification", "Validation", "Defect Repair", "Corrective Action", "Preventive Action", "Continuous Improvement", "Review", "PDCA Cycle", "PDSA Cycle", "Executing Process Group", "Quality Assurance", "Coaching", "Mentoring", "Continuous Learning", "Resource Smoothing", "Resource Optimization", "Acquire Resources", "Resource Leveling", "Systems Engineering", "Systems Analysis", "Kanban", "Make-or-Buy Analysis", "Risk Identification", "Identify Risks", "Qualitative Risk Analysis", "Quantitative Risk Analysis", "Statistical Sampling", "Escalation", "Risk Management", "Communication Methods", "Active Listening", "Retrospective Meeting", "Knowledge Management", "Coordination Meeting", "Knowledge Management (Metis)", "Change Management", "Organizational Process Assets", "Project Management", "Change Control", "Change Control System", "Benchmarking", "Tailoring", "Develop Project Plan", "Execute Project Plan", "Scrum", "Iteration Planning", "Iteration Retrospective", "Iteration Review", "Planning Poker", "Retrospective", "Brainstorming", "Crashing", "Fast Tracking", "Nominal Group Technique", "Planning Process Group", "Product Management", "Product Life Cycle"],
    Organization: ["Business Analyst", "Project Team", "Project Organization Chart", "RACI Chart", "Responsibility Assignment Matrix", "Scrum Team", "Scrum Master", "Development Team", "Virtual Team", "Center of Excellence", "Directive Leadership", "Supportive Leadership", "Governance", "Matrix Organization", "Performing Organization", "Supplier", "Escalation Line", "Communication Line", "Report Line", "Stakeholder", "Stakeholder Register", "Stakeholder Analysis", "Project Sponsor", "Project Manager", "Project Leader", "Enterprise Environmental Factors", "Change Control Board", "Operations", "Portfolio", "Program", "Program Management", "Decision Maker", "Decision Path", "Decision Route", "Approval Authority", "Approval Scheme", "Hub Person", "Power Map", "Key Person", "Product Owner"],
    Issue: ["Scope Creep", "Scope Change", "Requirement Change", "Schedule Variance", "Approval Delay", "Cost Variance", "Contingency Reserve", "Management Reserve", "Skill Mismatch", "Organizational Change", "Responsibility Boundary", "Knowledge Bottleneck", "Contingency", "Assumption", "Constraint", "Trigger Condition", "Silent Risk", "Risk Buffering", "Change", "Information Concentration", "Information Asymmetry", "Information Dispersion", "Communication Gap Risk", "Conflict", "Stakeholder Dynamics", "Slack", "Float"],
  };
  const m = {};
  Object.keys(g).forEach(c => g[c].forEach(t => { m[t] = c; }));
  return m;
})();
// Sample Gravity: the 84-node ontology plus every Glossary term as an extra node.
// Weighting is not decided yet: no edges, smallest size tier, scattered across the field (overlap accepted); colour = inferred core group.
let _sampleGravCache = null;
function getSampleGravityNodes() {
  if (_sampleGravCache) return _sampleGravCache;
  const outer = Math.max(1, ...ONT_GRAVITY_NODES.map(n => n.orbit ?? 1));
  const seen = new Set(ONT_GRAVITY_NODES.map(n => String(n.label || n.id).toLowerCase()));
  const extra = [];
  Object.keys(GLOSSARY_DATA).forEach(cat => GLOSSARY_DATA[cat].forEach(t => {
    const key = String(t.term).toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    extra.push({ id: "gl:" + t.term, label: t.term, abbr: t.term.slice(0, 2), category: GLOSSARY_NODE_CAT[t.term] || "Concept", orbit: outer, coupling: 1, glossary: true, gcat: cat });
  }));
  // Fixed identifiers (not a ranking): ontology nodes #001–#084 in definition order, glossary-only terms #085– in glossary order. Append-only.
  _sampleGravCache = [...ONT_GRAVITY_NODES.map((n, i) => ({ ...n, num: i + 1 })), ...extra.map((n, i) => ({ ...n, num: ONT_GRAVITY_NODES.length + i + 1 }))];
  return _sampleGravCache;
}
// Glossary <-> Gravity link: one entry per term (lower-case key) with its fixed number and its node id.
let _termIndexCache = null;
function getTermIndex() {
  if (_termIndexCache) return _termIndexCache;
  const byNode = {}, byTerm = {};
  getSampleGravityNodes().forEach(n => { byNode[String(n.label || n.id).toLowerCase()] = n; });
  Object.keys(GLOSSARY_DATA).forEach(cat => GLOSSARY_DATA[cat].forEach(t => {
    const k = String(t.term).toLowerCase();
    if (byTerm[k]) return;
    const n = byNode[k];
    byTerm[k] = { term: t.term, cat, def: t.def, num: n ? n.num : null, nodeId: n ? n.id : null };
  }));
  _termIndexCache = byTerm;
  return byTerm;
}
const fmtNum = (n) => "#" + String(n).padStart(3, "0");

// ── New UI theme (icon-rail redesign) ──
const NX = {
  rail1: "#0F2FC4", rail2: "#2756E8", accent: "#2257F0", pm: "#1B43D6",
  bg: "#F2F5FA", card: "#FFFFFF", line: "#DCE3EE", text: "#0D1530", sub: "#4A5570", weak: "#7A86A0",
  canvas: "#EDF1F6", canvasLine: "#D5DDE9", ring: "#8EA1C2",
};
// Gravity View category colors (flat fills). Concept/Artifact anchored on the Neo4j reference violet/mint.
const CAT_NEW = { Concept: "#802ADC", Organization: "#FFB98A", Process: "#40A1FF", Issue: "#FF8FB1", Artifact: "#7AF4C1" };
const nodeLabelOf = (n) => { const s = String(n.label || n.id || "").replace(/\n/g, ""); return s.length > 14 ? s.slice(0, 13) + "…" : s; };
const textWidth = (s, fs) => [...s].reduce((a, ch) => a + (ch.charCodeAt(0) > 255 ? fs : fs * 0.58), 0);

// Projectのgravity.nodes/edgesを実際に描画するグラフ。
// OntologyGraphは常時固定の84NodesMeaning空間を表示するもので、Projectのデータとは無関係。
// こちらはProjectごとのNodes数がそのまま反映される(新規PJなら空、体制図取込直後なら8、など)。
// size="page": 専用Gravity View(大きい・ラベル・ツールバーあり) / size="preview": Top用の読み取り専用プReview。
function ProjectGravityGraph(props) {
  if (!props.nodes || props.nodes.length === 0) return null;
  return <GravityGraphInner {...props} />;
}

// Short code for the grey node caption: acronym in parentheses, else initials of the words, else the first 3 letters.
function nodeAbbr(n) {
  if (n.abbr && !n.glossary) return String(n.abbr).toUpperCase();
  const label = String(n.label || n.id || "");
  const m = label.match(/\(([A-Za-z][A-Za-z0-9&]{1,5})\)/);
  if (m) return m[1].toUpperCase();
  const words = label.replace(/\(.*?\)/g, " ").split(/[\s\-\/]+/).filter(w => w && !/^(of|and|the|for|to|a|an|in|on|at|by)$/i.test(w));
  if (words.length >= 2) return words.slice(0, 4).map(w => w[0]).join("").toUpperCase();
  return (words[0] || label).slice(0, 3).toUpperCase();
}
function GravityGraphInner({ nodes, edges, selectedNode, onSelectNode, onSimulate, draggable = true, size = "page", query = "" }) {
  const isPage = size === "page";
  const [activeFilter, setActiveFilter] = useState("all");
  const hoverRef = useRef(null); // ホバー中のノードID。再描画を起こさず、DOMを直接更新して軽く動かす
  const tipRef = useRef(null);
  const [dragPos, setDragPos] = useState({}); // { nodeId: {x,y} } ドラッグで動かした位置の上書き
  const [draggingId, setDraggingId] = useState(null);
  const codeMode = "abbr"; // grey caption under every node: "#085_WBS"
  const dragMoved = useRef(false);
  const wrapRef = useRef(null);
  const svgRef = useRef(null);

  // Ring radii come from the original canvas (700x640 / 560x560). The drawing area is then made square and ~10% larger in height,
  // so the whole figure (rings + scattered nodes) reads as one circle and is shown ~10% smaller.
  const W0 = isPage ? 700 : 560, H0 = isPage ? 640 : 560;
  const maxRadius = (Math.min(W0, H0) / 2 - 52) / 0.88;
  const W = Math.round(H0 / 0.9), H = W, cx = W / 2, cy = H / 2;
  const maxOrbit = Math.max(1, ...nodes.filter(n => !n.glossary).map(n => n.orbit ?? 1));
  const rFromOrbit = (orbit) => (orbit / maxOrbit) * maxRadius * 0.88 + 22;

  // 半径 = orbit(中心核からの距離)。同心円上の距離にMeaningを持たせる。
  // ※接続数が多いほど中心に近づける、という仕様はまだ採用しない(HANによる重みづけが定まっていないため)。
  // Rings are unchanged (one per orbit). The inner 4 rings are Priority Lv1–Lv4: everything inside Lv4 is a high-priority node.
  // Glossary terms (lower priority) are placed at random outside the Lv4 ring.
  const LV = 4;
  const isOuter = (n) => !!n.glossary;

  // Nodesの大きさは「コア/サテライト」ではなく、そのNodesに繋がるエッジの本数(接続数)で決まる3段階ルール。
  // 大=PM(中心核のみ)／中=接続2本以上／小=接続0〜1本。
  const edgeCountOf = (nodeId) => (edges || []).reduce((acc, e) => {
    if (e.source && e.target) return acc + (e.source === nodeId || e.target === nodeId ? 1 : 0);
    if (typeof e.s === "number" && typeof e.t === "number") {
      const sa = nodes[e.s]?.id, sb = nodes[e.t]?.id;
      return acc + (sa === nodeId || sb === nodeId ? 1 : 0);
    }
    return acc;
  }, 0);
  // Nodesが多いとき(サンプルの84Nodes等)は、末端Nodesを小さくして中継Nodesとの差をはっきりさせる。
  const dense = nodes.length > 36;
  const TIER_RADIUS = isPage ? (dense ? { core: 32, mid: 17, small: 11 } : { core: 32, mid: 18, small: 14 }) : (dense ? { core: 24, mid: 12, small: 8 } : { core: 24, mid: 14, small: 10 });
  const sizeTier = (n) => n.orbit === 0 ? "core" : (edgeCountOf(n.id) >= 2 ? "mid" : "small");
  const packRadius = (n) => TIER_RADIUS[n.glossary ? "small" : sizeTier(n)];

  // 5Categoryのカテゴリごとに全周(360°)を扇形(セクター)に分け、セクターの幅はNodes数に比例させる。
  // セクター内は黄金角でばらして配置する(半径=軌道は据え置き)。Nodesが一か所に固まらず、できるだけ全周に散るようにする。
  const CAT_ORDER = ["concept", "org", "proc", "issue", "artifact"];
  const sectorOf = {};
  const sectorMembers = {};
  nodes.filter(n => n.orbit !== 0 && !isOuter(n)).forEach(n => { const k = CATEGORY_TO_ID[n.category] || "concept"; (sectorMembers[k] = sectorMembers[k] || []).push(n); });
  Object.values(sectorMembers).forEach(arr => arr.sort((a, b) => (a.orbit ?? 1) - (b.orbit ?? 1)));
  {
    const counts = CAT_ORDER.map(c => (sectorMembers[c] || []).length);
    const total = counts.reduce((a, b) => a + b, 0) || 1;
    const gapA = 0.12; // セクター間のすき間(rad)
    const arc = Math.PI * 2 - gapA * CAT_ORDER.length;
    let a0 = -Math.PI / 2 + gapA / 2;
    counts.forEach((c, i) => { const w = arc * c / total; sectorOf[CAT_ORDER[i]] = { start: a0, width: w }; a0 += w + gapA; });
  }

  // 各Nodesの「理想位置」(orbit×カテゴリで決まる、同心円上の位置)を求めたうえで、
  // 既に置いたNodesと重なる場合だけ、その理想位置の近くを局所的に探索してずらす。
  const gap = isPage ? 7 : 3;
  const placedCircles = [];
  const basePos = {};
  const coreN = nodes.find(n => n.orbit === 0);
  if (coreN) { basePos[coreN.id] = { x: cx, y: cy }; placedCircles.push({ x: cx, y: cy, r: packRadius(coreN) }); }

  [...nodes].filter(n => n.orbit !== 0 && !isOuter(n)).sort((a, b) => (a.orbit ?? 1) - (b.orbit ?? 1)).forEach(n => {
    const catId = CATEGORY_TO_ID[n.category] || "concept";
    const members = sectorMembers[catId] || [n];
    const idx = members.findIndex(g => g.id === n.id);
    const sec = sectorOf[catId] || { start: 0, width: 1 };
    const frac = members.length === 1 ? 0.5 : (idx * 0.6180339887) % 1;
    const ang = sec.start + sec.width * (0.08 + 0.84 * frac);
    const r0 = rFromOrbit(n.orbit ?? 1);
    const rr = packRadius(n);
    const clampXY = (px, py) => [Math.min(Math.max(px, rr + 2), W - rr - 2), Math.min(Math.max(py, rr + 2), H - rr - 2)];
    let [idealX, idealY] = clampXY(cx + Math.cos(ang) * r0, cy + Math.sin(ang) * r0);

    const collides = (x, y) => placedCircles.some(p => Math.hypot(x - p.x, y - p.y) < (rr + p.r + gap));
    let x = idealX, y = idealY;
    if (collides(x, y)) {
      let found = false;
      for (let dist = 4; dist <= 300 && !found; dist += 3.2) {
        for (let a = 0; a < Math.PI * 2; a += 0.28) {
          const [cx2, cy2] = clampXY(idealX + Math.cos(a) * dist, idealY + Math.sin(a) * dist);
          if (!collides(cx2, cy2)) { x = cx2; y = cy2; found = true; break; }
        }
      }
    }
    placedCircles.push({ x, y, r: rr });
    basePos[n.id] = { x, y };
  });
  // Outer (low-priority) nodes: random placement outside the Lv4 ring, densest around Lv5–Lv6 and thinning towards the edge (Lv7 side); overlap accepted.
  {
    const gl = nodes.filter(isOuter);
    const Rin = rFromOrbit(Math.min(LV, maxOrbit)) + 12, Rmax = W / 2 - 14;
    const step = rFromOrbit(2) - rFromOrbit(1), peak = rFromOrbit(maxOrbit) + 0.5 * step, sig = 0.85 * step;
    let seed = 20261220;
    const rnd = () => { seed = (seed + 0x6D2B79F5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
    gl.forEach((n) => {
      let rr = Rin;
      for (let k = 0; k < 200; k++) {
        rr = Math.sqrt(Rin * Rin + (Rmax * Rmax - Rin * Rin) * rnd());          // uniform over area
        const w = 0.3 + 0.7 * Math.exp(-(((rr - peak) / sig) ** 2));            // bias: dense at Lv5–6, sparse at the edge
        if (rnd() < w) break;
      }
      const a = rnd() * Math.PI * 2;
      basePos[n.id] = { x: cx + Math.cos(a) * rr, y: cy + Math.sin(a) * rr };
    });
  }
  // ドラッグで動かしたNodesも同様に盤面内へクランプする。それ以外は自動配置のまま。
  const pos = {};
  nodes.forEach(n => {
    const rr = packRadius(n);
    const p = dragPos[n.id] || basePos[n.id];
    pos[n.id] = p ? { x: Math.min(Math.max(p.x, rr + 2), W - rr - 2), y: Math.min(Math.max(p.y, rr + 2), H - rr - 2) } : p;
  });

  const isSimulating = Object.keys(dragPos).length > 0;

  // シミュレーション中の「仮の結合度」: Nodes間の距離が近いほど関連が強いとみなす簡易計算。
  // 実データのcoupling(strengthベース)とは別物で、あくまで配置による体感用。
  const simCoupling = {};
  if (isSimulating) {
    nodes.forEach(n => {
      let score = 0;
      nodes.forEach(m => {
        if (m.id === n.id) return;
        const d = Math.hypot(pos[n.id].x - pos[m.id].x, pos[n.id].y - pos[m.id].y) || 1;
        score += 60 / d;
      });
      simCoupling[n.id] = score;
    });
    const maxS = Math.max(...Object.values(simCoupling), 0.001);
    Object.keys(simCoupling).forEach(k => { simCoupling[k] = +(simCoupling[k] / maxS * 5).toFixed(1); });
  }

  useEffect(() => {
    onSimulate?.(isSimulating ? simCoupling : null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [JSON.stringify(dragPos)]);

  const toSvgCoords = (e) => {
    const rect = svgRef.current?.getBoundingClientRect();
    if (!rect) return { x: 0, y: 0 };
    return { x: (e.clientX - rect.left) * (W / rect.width), y: (e.clientY - rect.top) * (H / rect.height) };
  };
  const handlePointerMove = (e) => {
    if (draggingId) { dragMoved.current = true; setDragPos(prev => ({ ...prev, [draggingId]: toSvgCoords(e) })); return; }
    moveTip(e);
  };
  const moveTip = (e) => {
    const t = tipRef.current, rect = wrapRef.current?.getBoundingClientRect();
    if (t && rect && t.style.display !== "none") { t.style.left = (e.clientX - rect.left + 12) + "px"; t.style.top = (e.clientY - rect.top - 12) + "px"; }
  };
  const esc = (v) => String(v ?? "").replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const showTip = (n, e) => {
    const t = tipRef.current; if (!t) return;
    const c = displayCoupling(n);
    t.innerHTML = `<b style="font-weight:600">${esc(n.label || n.id)}</b>　${esc(n.category)}　coupling ${esc(c?.toFixed?.(1) ?? c)}${isSimulating ? " (est.)" : ""}`;
    t.style.display = "block"; moveTip(e);
  };
  const hideTip = () => { if (tipRef.current) tipRef.current.style.display = "none"; };
  const handleReset = () => setDragPos({});

  const colorFor = (n) => n.orbit === 0 ? NX.pm : (CAT_NEW[n.category] || "#8EA1C2");
  const displayCoupling = (n) => isSimulating ? (simCoupling[n.id] ?? n.coupling ?? 1) : (n.coupling || 1);
  const nodeR = (n) => isSimulating && n.orbit !== 0
    ? packRadius(n) * (0.8 + 0.4 * (displayCoupling(n) / 5)) // シミュレーション中は仮結合度に応じて変化(体感用)
    : packRadius(n); // 通常時はエッジ接続数ベースの3段階ルールに統一

  const resolvedEdges = (edges || []).map(e => {
    if (e.source && e.target) return { a: e.source, b: e.target, w: (e.strength ?? 0.5) * 4, hold: !!e.hold };
    if (typeof e.s === "number" && typeof e.t === "number" && nodes[e.s] && nodes[e.t]) return { a: nodes[e.s].id, b: nodes[e.t].id, w: e.w ?? 2 };
    return null;
  }).filter(e => e && pos[e.a] && pos[e.b]);

  const selId = selectedNode?.id;
  const adj = {};
  resolvedEdges.forEach(e => { (adj[e.a] = adj[e.a] || new Set()).add(e.b); (adj[e.b] = adj[e.b] || new Set()).add(e.a); });
  // ホバー強調: 軽い演出にとどめる。対象ノードと連携先は通常表示のまま、それ以外を少し薄くし、つながるエッジだけ青にする。
  // 再描画せずDOMを直接更新する(ノード数が多くても引っかからない)。優先順位: ドラッグ中 > ホバー中 > 選択中
  const applyFocus = () => {
    const svg = svgRef.current; if (!svg) return;
    const f = draggingId || hoverRef.current || selId || null;
    const nb = (f && adj[f]) || new Set();
    svg.querySelectorAll("[data-nid]").forEach(el => {
      const id = el.getAttribute("data-nid"), dim = el.getAttribute("data-dim") === "1";
      let op = dim ? 0.22 : 1;
      if (f && id !== f && !nb.has(id)) op = Math.min(op, 0.8);
      el.style.opacity = op;
    });
    svg.querySelectorAll("[data-cid]").forEach(el => {
      const id = el.getAttribute("data-cid"), dim = el.getAttribute("data-dim") === "1";
      el.style.opacity = dim ? 0.25 : (f && id !== f && !nb.has(id)) ? 0.76 : 0.95;
    });
    svg.querySelectorAll("[data-ea]").forEach(el => {
      const a = el.getAttribute("data-ea"), b = el.getAttribute("data-eb"), hold = el.getAttribute("data-hold") === "1";
      const hot = !!f && (a === f || b === f), w = parseFloat(el.getAttribute("data-w"));
      el.style.opacity = hot ? 1 : f ? 0.56 : 0.7;
      el.setAttribute("stroke", hold ? "#E39A1F" : hot ? NX.accent : "#9FB0CC");
      el.setAttribute("stroke-width", hot ? w + 1 : w);
    });
  };
  useEffect(applyFocus); // 描画のたびに現在の強調状態を再適用する
  const q = (query || "").trim().toLowerCase();
  const qNum = q.replace(/^#/, "");
  const matches = (n) => !q || String(n.label || n.id).toLowerCase().includes(q) || String(n.id).toLowerCase().includes(q)
    || (/^\d+$/.test(qNum) && codeOf[n.id] && (codeOf[n.id].num === qNum.padStart(3, "0") || codeOf[n.id].num.startsWith(qNum)));
  const catCount = (c) => nodes.filter(n => n.category === c).length;
  const fid = `nodeShadow-${size}`;

  // caption codes: "#12" = running number by priority; "O_#01" = core-group letter + running number within the group
  const codeOf = {};
  {
    const L = { concept: "C", org: "O", proc: "P", issue: "I", artifact: "A" }, seq = {};
    let g = 0;
    const withNum = nodes.map((n, i) => ({ n, num: typeof n.num === "number" ? n.num : i + 1 }));
    withNum.filter(x => x.n.orbit !== 0).sort((a, b) => a.num - b.num).forEach(({ n, num }) => {
      const id = CATEGORY_TO_ID[n.category] || "concept"; seq[id] = (seq[id] || 0) + 1; g += 1;
      codeOf[n.id] = { num: String(num).padStart(3, "0"), n: num, core: `${L[id]}_#${String(seq[id]).padStart(2, "0")}` };
    });
  }

  const chip = { display: "inline-flex", alignItems: "center", gap: 8, padding: "6px 12px", borderRadius: 999, background: "#fff", border: `1px solid ${NX.line}`, fontSize: 13, fontWeight: 500, color: "#2A3350", cursor: "pointer", fontFamily: "inherit", boxShadow: "0 1px 3px rgba(13,21,48,0.05)" };

  return (
    <div ref={wrapRef} style={{ position: "relative", width: "100%" }}>
      {isPage && (
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 10, alignItems: "center" }}>
          {Object.keys(CAT_NEW).map(c => {
            const id = CATEGORY_TO_ID[c];
            const on = activeFilter === "all" || activeFilter === id;
            return (
              <button key={c} onClick={() => setActiveFilter(activeFilter === id ? "all" : id)} style={{ ...chip, opacity: on ? 1 : 0.45, borderColor: activeFilter === id ? NX.accent : NX.line }}>
                <i style={{ width: 10, height: 10, borderRadius: "50%", background: CAT_NEW[c], display: "inline-block" }} />
                {c}<b style={{ fontWeight: 600 }}>{catCount(c)}</b>
              </button>
            );
          })}
          <div style={{ flex: 1 }} />
          {draggable && isSimulating && (
            <span style={{ fontSize: 12.5, fontWeight: 600, color: "#8A5300", background: "#FFF1D6", border: "1px solid #F5DDA6", borderRadius: 999, padding: "6px 12px" }}>Simulating</span>
          )}
          {draggable && (
            <button onClick={handleReset} disabled={!isSimulating} style={{ ...chip, cursor: isSimulating ? "pointer" : "default", color: isSimulating ? "#2A3350" : "#A9B3C7" }}>↺ Reset layout</button>
          )}
        </div>
      )}

      <svg ref={svgRef} viewBox={`0 0 ${W} ${H}`} style={{ width: "100%", height: "auto", display: "block", maxHeight: isPage ? "max(480px, calc(100vh / var(--ui-scale, 1) - 290px))" : undefined, cursor: draggingId ? "grabbing" : "default", userSelect: "none" }}
        onMouseMove={handlePointerMove}
        onMouseUp={() => setDraggingId(null)}
        onMouseLeave={() => { setDraggingId(null); hoverRef.current = null; hideTip(); applyFocus(); }}>
        <defs>
          <filter id={fid} x="-40%" y="-40%" width="180%" height="180%">
            <feDropShadow dx="0" dy="2" stdDeviation="3" floodColor="#0D1530" floodOpacity="0.20" />
          </filter>
        </defs>
        {/* 同心円(真円)。軌道ごとに1本。縦の破線で左=Dynamic / 右=Static の2領域に分ける */}
        {Array.from({ length: maxOrbit }, (_, i) => i + 1).map(o => (
          <circle key={o} cx={cx} cy={cy} r={rFromOrbit(o)} fill="none" stroke={NX.ring} strokeWidth={1} strokeDasharray="4 5" opacity={isPage ? 0.9 : 0.8} />
        ))}
        {isPage && Array.from({ length: Math.min(LV, maxOrbit) }, (_, i) => i + 1).map(o => (
          <text key={"lv" + o} x={cx + 4} y={cy - rFromOrbit(o) - 4} fontSize={9} fontWeight={600} fill="#9AA5BA" style={{ pointerEvents: "none", letterSpacing: "0.04em" }}>Lv{o}</text>
        ))}
        {resolvedEdges.map((e, i) => {
          const na = nodes.find(n => n.id === e.a), nb = nodes.find(n => n.id === e.b);
          const relevant = activeFilter === "all" || (CATEGORY_TO_ID[na?.category] === activeFilter && CATEGORY_TO_ID[nb?.category] === activeFilter);
          if (!relevant) return null;
          const w = Math.max(0.8, e.w * 0.3);
          return (
            <line key={i} data-ea={e.a} data-eb={e.b} data-hold={e.hold ? "1" : "0"} data-w={w} x1={pos[e.a].x} y1={pos[e.a].y} x2={pos[e.b].x} y2={pos[e.b].y}
              stroke={e.hold ? "#E39A1F" : "#9FB0CC"} strokeWidth={w}
              strokeDasharray={e.hold ? "5 4" : undefined} opacity={0.7} style={{ transition: "opacity 0.1s" }} />
          );
        })}
        {[...nodes.filter(isOuter), ...nodes.filter(n => !isOuter(n))].map((n) => {
          const p = pos[n.id]; if (!p) return null;
          const catId = CATEGORY_TO_ID[n.category] || "concept";
          if (!(activeFilter === "all" || catId === activeFilter || n.orbit === 0)) return null;
          const isSel = selId === n.id, isDragging = draggingId === n.id;
          const r = nodeR(n) + (isDragging ? 2 : 0);
          const dim = !matches(n);
          return (
            <g key={n.id} data-nid={n.id} data-dim={dim ? "1" : "0"} opacity={dim ? 0.22 : 1} style={{ transition: "opacity 0.1s", cursor: draggable ? (isDragging ? "grabbing" : "grab") : "pointer" }}
              onClick={() => { if (dragMoved.current) { dragMoved.current = false; return; } onSelectNode?.(isSel ? null : n); }}
              onMouseDown={(e) => { if (!draggable) return; e.stopPropagation(); dragMoved.current = false; setDraggingId(n.id); }}
              onMouseEnter={(e) => {
                if (draggingId) return;
                hoverRef.current = n.id; showTip(n, e); applyFocus();
              }}
              onMouseLeave={() => { hoverRef.current = null; hideTip(); applyFocus(); }}
            >
              {isSel && <circle cx={p.x} cy={p.y} r={r + 5} fill="none" stroke={NX.accent} strokeWidth={3} />}
              <circle cx={p.x} cy={p.y} r={r} fill={colorFor(n)} filter={`url(#${fid})`} />
              {n.orbit === 0 && (
                <text x={p.x} y={p.y} textAnchor="middle" dominantBaseline="central" fontSize={isPage ? 17 : 12} fontWeight={700} fill="#fff" style={{ pointerEvents: "none" }}>PM</text>
              )}
            </g>
          );
        })}
        {/* grey captions under every node (page and Top preview) */}
        {codeMode !== "off" && nodes.map((n) => {
          const p = pos[n.id]; if (!p || n.orbit === 0) return null;
          const catId = CATEGORY_TO_ID[n.category] || "concept";
          if (!(activeFilter === "all" || catId === activeFilter)) return null;
          const code = codeMode === "abbr" ? `#${codeOf[n.id]?.num}_${nodeAbbr(n)}` : codeMode === "num" ? `#${codeOf[n.id]?.num}` : codeOf[n.id]?.core;
          return <text key={"c" + n.id} data-cid={n.id} data-dim={matches(n) ? "0" : "1"} x={p.x} y={p.y + nodeR(n) + 9} textAnchor="middle" fontSize={8.5} fill="#9AA5BA" opacity={matches(n) ? 0.95 : 0.25} style={{ pointerEvents: "none", transition: "opacity 0.1s" }}>{code}</text>;
        })}
      </svg>

      <div ref={tipRef} style={{ display: "none", position: "absolute", left: 0, top: 0, background: "#fff", color: "#2A3350", border: `1px solid ${NX.line}`, boxShadow: "0 4px 14px rgba(13,21,48,0.14)", fontSize: 12, padding: "6px 10px", borderRadius: 10, pointerEvents: "none", whiteSpace: "nowrap", zIndex: 10 }} />
      {isPage && draggable && isSimulating && (
        <div style={{ fontSize: 12, color: NX.weak, marginTop: 8 }}>
          Nodes placed closer together are assumed to be more strongly related; coupling and ranking are estimated from this layout. Your data is not changed.
        </div>
      )}
    </div>
  );
}


const ONT_CAT_ANGLE={ concept:-Math.PI*0.5, org:Math.PI*0.1, proc:Math.PI*0.6, issue:Math.PI*1.1, artifact:Math.PI*1.6 };
const ONT_CAT_SPAN={ concept:1.8, org:1.7, proc:1.4, issue:1.2, artifact:1.1 };
// category("Concept"等の表記)→ONT_CATSのid("concept"等)への変換。ProjectGravityGraph用。
const CATEGORY_TO_ID = { Concept:"concept", Organization:"org", Process:"proc", Issue:"issue", Artifact:"artifact" };

function OntologyGraph() {
  const canvasRef = useRef(null);
  const [activeFilter, setActiveFilter] = useState("all");
  const [hovered, setHovered] = useState(null);
  const [tooltip, setTooltip] = useState(null);
  const posRef = useRef({});

  function buildLayout(W, H) {
    const cx=W/2, cy=(H||W)/2;
    const base=W*0.47;
    const rScale=[0, 0.18, 0.34, 0.52, 0.70, 0.96];
    const CAT_ANGLE=ONT_CAT_ANGLE;
    const CAT_SPAN=ONT_CAT_SPAN;
    const byOrbitCat={};
    ONT_NODES.forEach(n=>{ const k=`${n.orbit}_${n.cat}`; if(!byOrbitCat[k]) byOrbitCat[k]=[]; byOrbitCat[k].push(n); });
    let seed=42;
    function rnd(){ seed=(seed*1664525+1013904223)&0xffffffff; return (seed>>>0)/4294967295; }
    const pos={};
    // 初期配置（jitterなし、角度均等）
    ONT_NODES.forEach(n=>{
      if(n.orbit===0){ pos[n.id]={x:cx,y:cy}; return; }
      const r=(rScale[n.orbit]||0.88)*base;
      const group=byOrbitCat[`${n.orbit}_${n.cat}`]||[n];
      const idx=group.findIndex(g=>g.id===n.id);
      const total=group.length;
      const centerAng=CAT_ANGLE[n.cat]||0;
      const span=CAT_SPAN[n.cat]||1.2;
      const baseAng=total===1?centerAng:centerAng-span/2+(idx/(total-1))*span;
      // jitterを小さく抑える（0.08rad以内）
      const jitter=(rnd()-0.5)*0.08;
      pos[n.id]={x:cx+Math.cos(baseAng+jitter)*r, y:cy+Math.sin(baseAng+jitter)*r};
    });
    // 反発処理：Nodes同士が近すぎる場合に押し離す（20回反復）
    const minDist=26; // Nodes直径+余白
    const ids=ONT_NODES.filter(n=>n.orbit>0).map(n=>n.id);
    for(let iter=0;iter<20;iter++){
      for(let i=0;i<ids.length;i++){
        for(let j=i+1;j<ids.length;j++){
          const a=pos[ids[i]], b=pos[ids[j]];
          const dx=b.x-a.x, dy=b.y-a.y;
          const d=Math.hypot(dx,dy)||0.01;
          if(d<minDist){
            const push=(minDist-d)/2;
            const nx=dx/d, ny=dy/d;
            pos[ids[i]]={x:a.x-nx*push*0.5, y:a.y-ny*push*0.5};
            pos[ids[j]]={x:b.x+nx*push*0.5, y:b.y+ny*push*0.5};
          }
        }
      }
    }
    return pos;
  }

  function nodeR(n){ return n.orbit===0?20:(n.core?13:10); }
  function edgePt(ax,ay,ra,bx,by){
    const dx=bx-ax,dy=by-ay,d=Math.hypot(dx,dy)||1;
    return {x:ax+dx/d*ra, y:ay+dy/d*ra};
  }

  function draw(W, H, pos, filter, hov) {
    const canvas=canvasRef.current;
    if(!canvas) return;
    const ctx=canvas.getContext("2d");
    ctx.clearRect(0,0,W,H);
    const cx=W/2, cy=H/2;
    const base=W*0.47;
    const rScale=[0,0.18,0.34,0.52,0.70,0.96];
    const orbitCol="rgba(0,0,0,0.10)";
    for(let i=1;i<=5;i++){
      const r=rScale[i]*base;
      ctx.beginPath(); ctx.arc(cx,cy,r,0,Math.PI*2);
      ctx.strokeStyle=orbitCol; ctx.lineWidth=0.8;
      ctx.setLineDash([5,4]); ctx.stroke(); ctx.setLineDash([]);
    }
    ONT_EDGES.forEach(([a,b])=>{
      const na=ONT_NODES.find(n=>n.id===a), nb=ONT_NODES.find(n=>n.id===b);
      if(!na||!nb) return;
      const showA=filter==="all"||na.cat===filter||na.orbit===0;
      const showB=filter==="all"||nb.cat===filter||nb.orbit===0;
      if(!showA||!showB) return;
      const pa=pos[a], pb=pos[b];
      if(!pa||!pb) return;
      const s=edgePt(pa.x,pa.y,nodeR(na)+1,pb.x,pb.y);
      const e=edgePt(pb.x,pb.y,nodeR(nb)+2,pa.x,pa.y);
      const col=nb.orbit===0?"#802ADC":(ONT_CAT_COLOR[nb.cat]||"#888");
      ctx.beginPath(); ctx.moveTo(s.x,s.y); ctx.lineTo(e.x,e.y);
      ctx.strokeStyle=col+"55"; ctx.lineWidth=1.0; ctx.stroke();
      const ang=Math.atan2(e.y-s.y,e.x-s.x), hs=6;
      ctx.beginPath();
      ctx.moveTo(e.x,e.y);
      ctx.lineTo(e.x-hs*Math.cos(ang-0.38),e.y-hs*Math.sin(ang-0.38));
      ctx.lineTo(e.x-hs*Math.cos(ang+0.38),e.y-hs*Math.sin(ang+0.38));
      ctx.closePath(); ctx.fillStyle=col+"55"; ctx.fill();
    });
    ONT_NODES.forEach(n=>{
      const show=filter==="all"||n.cat===filter||n.orbit===0;
      if(!show) return;
      const p=pos[n.id]; if(!p) return;
      const isHov=hov===n.id;
      const color=n.orbit===0?"#802ADC":(ONT_CAT_COLOR[n.cat]||"#888");
      const r=nodeR(n)+(isHov?2:0);
      ctx.beginPath(); ctx.arc(p.x,p.y,r,0,Math.PI*2);
      ctx.fillStyle=color+"22"; ctx.fill();
      ctx.strokeStyle=color; ctx.lineWidth=n.orbit===0?2.5:(n.core?1.6:0.8); ctx.stroke();
      ctx.fillStyle=color;
      ctx.textAlign="center"; ctx.textBaseline="middle";
      const ch=n.abbr||n.label.slice(0,2);
      ctx.font=`${n.orbit===0?700:(n.core?600:400)} ${n.orbit===0?11:(n.core?9:8)}px sans-serif`;
      ctx.fillText(ch,p.x,p.y);
    });
  }

  useEffect(()=>{
    const canvas=canvasRef.current; if(!canvas) return;
    const dpr=window.devicePixelRatio||1;
    const W=canvas.parentElement.clientWidth||500;
    const H=Math.round(W*0.95);
    canvas.style.width=W+"px";
    canvas.style.height=H+"px";
    canvas.width=Math.round(W*dpr);
    canvas.height=Math.round(H*dpr);
    const ctx=canvas.getContext("2d");
    ctx.scale(dpr,dpr);
    const pos=buildLayout(W,H);
    posRef.current={pos,W,H,dpr};
    draw(W,H,pos,activeFilter,hovered);
    const ro=new ResizeObserver(()=>{
      const nW=canvas.parentElement.clientWidth||500;
      const nH=Math.round(nW*0.95);
      canvas.style.width=nW+"px";
      canvas.style.height=nH+"px";
      canvas.width=Math.round(nW*dpr);
      canvas.height=Math.round(nH*dpr);
      const c2=canvas.getContext("2d");
      c2.scale(dpr,dpr);
      const nPos=buildLayout(nW,nH);
      posRef.current={pos:nPos,W:nW,H:nH,dpr};
      draw(nW,nH,nPos,activeFilter,hovered);
    });
    ro.observe(canvas.parentElement);
    return ()=>ro.disconnect();
  },[activeFilter,hovered]);

  function handleMouseMove(e){
    const canvas=canvasRef.current; if(!canvas) return;
    const rect=canvas.getBoundingClientRect();
    const {W,H}=posRef.current||{W:rect.width,H:rect.height};
    const scX=W/rect.width, scY=(H||W)/rect.height;
    const mx=(e.clientX-rect.left)*scX;
    const my=(e.clientY-rect.top)*scY;
    let found=null;
    ONT_NODES.forEach(n=>{
      if(activeFilter!=="all"&&n.cat!==activeFilter&&n.orbit!==0) return;
      const p=(posRef.current?.pos||posRef.current||{})[n.id];
      if(p&&Math.hypot(mx-p.x,my-p.y)<nodeR(n)+4) found=n.id;
    });
    setHovered(found);
    if(found){
      const node=ONT_NODES.find(n=>n.id===found);
      const cat=ONT_CATS.find(c=>c.id===node.cat);
      setTooltip({label:node.label, cat:cat?.label||"", x:e.clientX-rect.left+10, y:e.clientY-rect.top-10});
    } else setTooltip(null);
  }

  return (
    <div>
      {/* カテゴリフィルター */}
      <div style={{ display:"flex", flexWrap:"wrap", gap:4, marginBottom:8 }}>
        {[{id:"all",label:"All",color:"#7A86A0"},...ONT_CATS].map(c=>(
          <button key={c.id} onClick={()=>setActiveFilter(c.id)} style={{
            fontSize:9, fontWeight:600, padding:"2px 8px", borderRadius:10,
            border:`1px solid ${c.color}`,
            background:activeFilter===c.id?c.color:"transparent",
            color:activeFilter===c.id?"#fff":c.color,
            cursor:"pointer",
          }}>{c.label}</button>
        ))}
      </div>
      <div style={{ position:"relative" }}>
        <canvas ref={canvasRef} style={{ display:"block", width:"100%", cursor:"default" }}
          onMouseMove={handleMouseMove} onMouseLeave={()=>{ setHovered(null); setTooltip(null); }} />
        {tooltip && (
          <div style={{
            position:"absolute", left:tooltip.x, top:tooltip.y,
            background:C.bgCard, border:`1px solid ${C.border}`, borderRadius:6,
            padding:"5px 9px", fontSize:11, pointerEvents:"none", zIndex:10,
            boxShadow:"0 2px 8px rgba(0,0,0,0.08)",
          }}>
            <div style={{ fontWeight:700, color:C.text, marginBottom:2 }}>{tooltip.label}</div>
            <div style={{ color:C.textWeak, fontSize:10 }}>{tooltip.cat}</div>
          </div>
        )}
      </div>
      {/* 凡例 */}
      <div style={{ display:"flex", flexWrap:"wrap", gap:8, marginTop:8 }}>
        {ONT_CATS.map(c=>(
          <div key={c.id} style={{ display:"flex", alignItems:"center", gap:4, fontSize:9, color:C.textWeak }}>
            <div style={{ width:8, height:8, borderRadius:"50%", background:c.color+"22", border:`1px solid ${c.color}` }} />
            {c.label}
          </div>
        ))}
      </div>
    </div>
  );
}


// ── Stakeholder View（体制図） ──
const DEFAULT_CHART = {
  nodes: [
    { id:"n1",  label:"Project\nOwner",    row:0, col:4 },
    { id:"n2",  label:"PM",row:1, col:4 },
    { id:"n3",  label:"Front-end\nProject\nLeader", row:2, col:2 },
    { id:"n4",  label:"Back-end\nProject\nLeader",  row:2, col:6 },
    { id:"n5",  label:"UI Dev\nTeam Leader",    row:3, col:1 },
    { id:"n6",  label:"Site Design\nTeam Leader", row:3, col:2 },
    { id:"n7",  label:"SEO Content\nTeam Leader", row:3, col:3 },
    { id:"n8",  label:"Server Dev\nTeam Leader", row:3, col:5 },
    { id:"n9",  label:"Database\nTeam Leader", row:3, col:6 },
    { id:"n10", label:"Cloud Dev\nTeam Leader", row:3, col:7 },
    { id:"n11", label:"SE",      row:4, col:1 },
    { id:"n12", label:"Editor",row:4, col:3 },
    { id:"n13", label:"SE",      row:4, col:5 },
    { id:"n14", label:"SE",      row:4, col:6 },
    { id:"n15", label:"SE",      row:4, col:7 },
    { id:"n16", label:"PG",      row:5, col:1 },
    { id:"n17", label:"Web Designer", row:5, col:2 },
    { id:"n18", label:"Writer", row:5, col:3 },
    { id:"n19", label:"PG",      row:5, col:5 },
    { id:"n20", label:"PG",      row:5, col:6 },
    { id:"n21", label:"PG",      row:5, col:7 },
  ],
  edges: [
    ["n1","n2"],
    ["n2","n3"],["n2","n4"],
    ["n3","n5"],["n3","n6"],["n3","n7"],
    ["n4","n8"],["n4","n9"],["n4","n10"],
    ["n5","n11"],["n6","n17"],["n7","n12"],["n7","n18"],
    ["n8","n13"],["n9","n14"],["n10","n15"],
    ["n11","n16"],["n13","n19"],["n14","n20"],["n15","n21"],
  ]
};

function StakeholderView({ project, onChange }) {
  // ── 初期データ ──
  // project.stakeholderChart が既にあれば(=編集済み or CSV取込済み)それを正として使う。
  // 無ければ従来通り、固定テンプレート23Nodesに project.stakeholderNames(名前のみ)を適用する。
  const sNames = project?.stakeholderNames || {};
  const initNodes = () => {
    if (project?.stakeholderChart?.nodes) return project.stakeholderChart.nodes;
    return [
    { id:"n1",  label:"Project\nOwner",              row:0, col:4,  name:sNames.n1?.name||"", isVendor:sNames.n1?.isVendor||false, scope:"", note:"" },
    { id:"n2",  label:"PM",                                   row:1, col:4,  name:sNames.n2?.name||"", isVendor:sNames.n2?.isVendor||false, scope:"", note:"" },
    { id:"n3",  label:"PMO",                                  row:1, col:7,  name:sNames.n3?.name||"", isVendor:sNames.n3?.isVendor||false, scope:"", note:"" },
    { id:"n4",  label:"Front-end\nLeader",             row:2, col:2,  name:sNames.n4?.name||"", isVendor:sNames.n4?.isVendor||false, scope:"", note:"" },
    { id:"n5",  label:"Back-end\nLeader",               row:2, col:6,  name:sNames.n5?.name||"", isVendor:sNames.n5?.isVendor||false, scope:"", note:"" },
    { id:"n6",  label:"UI Dev\nTeam Leader",               row:3, col:1,  name:sNames.n6?.name||"", isVendor:sNames.n6?.isVendor||false, scope:"", note:"" },
    { id:"n7",  label:"Site Design\nTeam Leader",       row:3, col:2,  name:sNames.n7?.name||"", isVendor:sNames.n7?.isVendor||false, scope:"", note:"" },
    { id:"n8",  label:"SEO Content\nTeam Leader",    row:3, col:3,  name:sNames.n8?.name||"", isVendor:sNames.n8?.isVendor||false, scope:"", note:"" },
    { id:"n9",  label:"Server Dev\nTeam Leader",         row:3, col:5,  name:sNames.n9?.name||"", isVendor:sNames.n9?.isVendor||false, scope:"", note:"" },
    { id:"n10", label:"Database\nTeam Leader",         row:3, col:6,  name:sNames.n10?.name||"", isVendor:sNames.n10?.isVendor||false, scope:"", note:"" },
    { id:"n11", label:"Cloud Dev\nTeam Leader",         row:3, col:7,  name:sNames.n11?.name||"", isVendor:sNames.n11?.isVendor||false, scope:"", note:"" },
    { id:"n12", label:"SE",            row:4, col:1,  name:sNames.n12?.name||"", isVendor:sNames.n12?.isVendor||false, scope:"", note:"" },
    { id:"n13", label:"Director",  row:4, col:2,  name:sNames.n13?.name||"", isVendor:sNames.n13?.isVendor||false, scope:"", note:"" },
    { id:"n14", label:"Editor",    row:4, col:3,  name:sNames.n14?.name||"", isVendor:sNames.n14?.isVendor||false, scope:"", note:"" },
    { id:"n15", label:"SE",            row:4, col:5,  name:sNames.n15?.name||"", isVendor:sNames.n15?.isVendor||false, scope:"", note:"" },
    { id:"n16", label:"SE",            row:4, col:6,  name:sNames.n16?.name||"", isVendor:sNames.n16?.isVendor||false, scope:"", note:"" },
    { id:"n17", label:"SE",            row:4, col:7,  name:sNames.n17?.name||"", isVendor:sNames.n17?.isVendor||false, scope:"", note:"" },
    { id:"n18", label:"PG",            row:5, col:1,  name:sNames.n18?.name||"", isVendor:sNames.n18?.isVendor||false, scope:"", note:"" },
    { id:"n19", label:"Web Designer", row:5, col:2,  name:sNames.n19?.name||"", isVendor:sNames.n19?.isVendor||false, scope:"", note:"" },
    { id:"n20", label:"Writer",      row:5, col:3,  name:sNames.n20?.name||"", isVendor:sNames.n20?.isVendor||false, scope:"", note:"" },
    { id:"n21", label:"PG",            row:5, col:5,  name:sNames.n21?.name||"", isVendor:sNames.n21?.isVendor||false, scope:"", note:"" },
    { id:"n22", label:"PG",            row:5, col:6,  name:sNames.n22?.name||"", isVendor:sNames.n22?.isVendor||false, scope:"", note:"" },
    { id:"n23", label:"PG",            row:5, col:7,  name:sNames.n23?.name||"", isVendor:sNames.n23?.isVendor||false, scope:"", note:"" },
    ];
  };
  const initEdges = () => {
    if (project?.stakeholderChart?.edges) return project.stakeholderChart.edges;
    return [
    ["n1","n2"],["n2","n3"],
    ["n2","n4"],["n2","n5"],
    ["n4","n6"],["n4","n7"],["n4","n8"],
    ["n5","n9"],["n5","n10"],["n5","n11"],
    ["n6","n12"],["n7","n13"],["n8","n14"],
    ["n9","n15"],["n10","n16"],["n11","n17"],
    ["n12","n18"],["n13","n19"],["n14","n20"],
    ["n15","n21"],["n16","n22"],["n17","n23"],
    ];
  };

  const [nodes, setNodes] = useState(initNodes);
  const [edges, setEdges] = useState(initEdges);
  const [selectedId, setSelectedId] = useState(null);
  const [saved, setSaved] = useState({});
  // 編集モード: null | "move" | "connect"
  const [editMode, setEditMode] = useState(null);
  const [connectFrom, setConnectFrom] = useState(null);
  const [dragInfo, setDragInfo] = useState(null);

  // Project切り替え時に体制図を再初期化
  useEffect(() => {
    setNodes(initNodes());
    setEdges(initEdges());
    setSelectedId(null);
  }, [project?.id]);

  // 編集内容を親(project.stakeholderChart)へ書き戻す。
  // 初回マウント時・Project切り替え直後も含め、nodes/edgesが変わるたび毎回同期する。
  useEffect(() => {
    if (!onChange) return;
    onChange({ nodes, edges });
  }, [nodes, edges]);

  const COL_W=150, ROW_H=112, PAD_X=36, PAD_Y=28, BOX_W=132, BOX_H=78;
  const maxCol = Math.max(...nodes.map(n=>n.col), 0);
  const maxRow = Math.max(...nodes.map(n=>n.row), 0);
  const SVG_W = (maxCol+2)*COL_W + PAD_X*2;
  const SVG_H = (maxRow+2)*ROW_H + PAD_Y*2;

  // Complexityスコア
  const layerCount = maxRow + 1;
  const nodeCount  = nodes.length;
  const complexity = Math.round((layerCount * 1.5 + nodeCount * 0.5) * 10) / 10;

  function nodePos(n){ return { x: PAD_X+n.col*COL_W+COL_W/2, y: PAD_Y+n.row*ROW_H+ROW_H/2 }; }
  function genId(){ return "n"+Date.now()+Math.floor(Math.random()*1000); }

  const selectedNode = nodes.find(n=>n.id===selectedId);

  // ── Nodes操作 ──
  function addNode() {
    const newId = genId();
    setNodes(ns=>[...ns, { id:newId, label:"New role", row:maxRow+1, col:Math.floor((maxCol+1)/2), name:"", scope:"", note:"" }]);
    setSelectedId(newId);
  }
  function deleteNode(id) {
    setNodes(ns=>ns.filter(n=>n.id!==id));
    setEdges(es=>es.filter(([a,b])=>a!==id&&b!==id));
    setSelectedId(null);
  }
  function updateNode(id, field, val) {
    setNodes(ns=>ns.map(n=>n.id===id?{...n,[field]:val}:n));
  }
  function moveNode(id, drow, dcol) {
    setNodes(ns=>ns.map(n=>n.id===id?{...n, row:Math.max(0,n.row+drow), col:Math.max(0,n.col+dcol)}:n));
  }
  function saveDet(id) {
    setSaved(s=>({...s,[id]:true}));
    setTimeout(()=>setSaved(s=>({...s,[id]:false})),1800);
  }

  // ── エッジ操作 ──
  function toggleEdge(fromId, toId) {
    if(fromId===toId) return;
    const exists = edges.some(([a,b])=>a===fromId&&b===toId);
    if(exists) setEdges(es=>es.filter(([a,b])=>!(a===fromId&&b===toId)));
    else setEdges(es=>[...es,[fromId,toId]]);
  }

  // ── CSVインポート ──
  function handleCSV(e) {
    const file = e.target.files[0]; if(!file) return;
    const reader = new FileReader();
    reader.onload = ev => {
      const lines = ev.target.result.split("\n").map(l=>l.trim()).filter(Boolean);
      const header = lines[0].split(",").map(s=>s.trim());
      const ri=header.indexOf("role"), ni=header.indexOf("name"), pi=header.indexOf("parent");
      if(ri<0||pi<0){ alert("The CSV needs role and parent columns"); return; }
      const rows = lines.slice(1).map(l=>{ const c=l.split(","); return { role:c[ri]?.trim()||"", name:c[ni]?.trim()||"", parent:c[pi]?.trim()||"" }; });
      const { nodes: newNodes, edges: newEdges } = layoutOrgTree(rows);
      setNodes(newNodes);
      setEdges(newEdges);
      setSelectedId(null);
    };
    reader.readAsText(file);
    e.target.value="";
  }

  // ── CSVエクスポート ──
  function exportCSV() {
    const lines=["role,name,parent"];
    const parentMap={};
    edges.forEach(([a,b])=>{ parentMap[b]=a; });
    nodes.forEach(n=>{
      const parentNode=parentMap[n.id]?nodes.find(x=>x.id===parentMap[n.id]):null;
      lines.push(`${n.label.replace(/\n/g," ")},${n.name||""},${parentNode?parentNode.label.replace(/\n/g," "):""}`);
    });
    const blob=new Blob(["\uFEFF"+lines.join("\n")],{type:"text/csv;charset=utf-8"});
    const url=URL.createObjectURL(blob);
    const a=document.createElement("a"); a.href=url; a.download="stakeholders.csv"; a.click();
    URL.revokeObjectURL(url);
  }

  // ── Nodesクリック処理 ──
  function handleNodeClick(n) {
    if(editMode==="connect") {
      if(!connectFrom) { setConnectFrom(n.id); return; }
      if(connectFrom!==n.id) toggleEdge(connectFrom, n.id);
      setConnectFrom(null);
    } else {
      setSelectedId(selectedId===n.id?null:n.id);
    }
  }

  return (
    <div style={{display:"flex",flex:1,overflow:"hidden",background:NX.card,borderRadius:24,border:`1px solid ${NX.line}`,fontFamily:FONT}}>

      {/* 体制図エリア */}
      <div style={{flex:1,overflow:"hidden",display:"flex",flexDirection:"column",minWidth:0}}>

        {/* ヘッダー */}
        <div style={{padding:"16px 22px",borderBottom:`1px solid ${NX.line}`,background:NX.card,display:"flex",alignItems:"center",gap:10,flexShrink:0,flexWrap:"wrap"}}>
          <span style={{fontSize:17,fontWeight:700,color:NX.text}}>Team structure</span>

          {/* Complexityスコア */}
          <div style={{display:"flex",alignItems:"center",gap:6,marginLeft:8,padding:"6px 14px",background:"#F5F8FC",borderRadius:999,border:`1px solid ${NX.line}`}}>
            <span style={{fontSize:12,color:NX.weak,fontFamily: FONT}}>Layers</span>
            <span style={{fontSize:14,fontWeight:700,color:layerCount>=7?C.critical:layerCount>=5?C.warning:C.thing}}>{layerCount}</span>
            <span style={{fontSize:12,color:NX.line}}>|</span>
            <span style={{fontSize:12,color:NX.weak,fontFamily: FONT}}>Nodes</span>
            <span style={{fontSize:14,fontWeight:700,color:NX.text}}>{nodeCount}</span>
            <span style={{fontSize:12,color:NX.line}}>|</span>
            <span style={{fontSize:12,color:NX.weak,fontFamily: FONT}}>Complexity</span>
            <span style={{fontSize:14,fontWeight:700,color:complexity>=20?C.critical:complexity>=12?C.warning:C.thing}}>{complexity}</span>
          </div>

          <div style={{flex:1}}/>

          {/* 編集モードトグル */}
          <div style={{display:"flex",gap:8}}>
            <button onClick={()=>{setEditMode(editMode==="connect"?null:"connect");setConnectFrom(null);}}
              style={{fontSize:13,fontWeight:600,padding:"8px 16px",borderRadius:999,border:`1px solid ${NX.line}`,fontFamily:FONT,
                background:editMode==="connect"?NX.accent:"#fff",
                color:editMode==="connect"?"#fff":NX.sub,cursor:"pointer"}}>
              {editMode==="connect"?`Connecting ${connectFrom?"→ click to choose the target":"→ choose the source"}`:  "Edit line"}
            </button>
            <button onClick={addNode}
              style={{fontSize:13,fontWeight:600,padding:"8px 16px",borderRadius:999,border:"none",fontFamily:FONT,background:NX.accent,color:"#fff",cursor:"pointer"}}>
              + Add role
            </button>
          </div>

          {/* CSV操作 */}
          <label style={{fontSize:13,fontWeight:600,padding:"8px 16px",borderRadius:999,border:`1px solid ${NX.line}`,fontFamily:FONT,background:"#fff",color:NX.sub,cursor:"pointer"}}>
            Import CSV
            <input type="file" accept=".csv" onChange={handleCSV} style={{display:"none"}}/>
          </label>
          <button onClick={exportCSV}
            style={{fontSize:13,fontWeight:600,padding:"8px 16px",borderRadius:999,border:`1px solid ${NX.line}`,fontFamily:FONT,background:"#fff",color:NX.sub,cursor:"pointer"}}>
            Export
          </button>
        </div>

        {/* SVG体制図 */}
        <div style={{flex:1,overflow:"auto",padding:"16px 20px",background:C.bgCard}}>
          <svg width={SVG_W} height={SVG_H} style={{display:"block",minWidth:SVG_W}}>

            {/* グリッドガイド（薄く） */}
            {Array.from({length:maxRow+2}).map((_,r)=>(
              <line key={"r"+r} x1={0} y1={PAD_Y+r*ROW_H} x2={SVG_W} y2={PAD_Y+r*ROW_H}
                stroke={NX.line} strokeWidth={1} strokeDasharray="3 5" opacity={0.7}/>
            ))}
            {/* 層ラベル */}
            {Array.from({length:maxRow+1}).map((_,r)=>(
              <text key={"rl"+r} x={8} y={PAD_Y+r*ROW_H+ROW_H/2}
                fontSize={11} fontWeight={600} fill={NX.weak} fontFamily={FONT}
                dominantBaseline="middle">L{r}</text>
            ))}

            {/* エッジ（Nodesより先に描画してボックスが上レイヤーになる） */}
            <g>
            {edges.map(([aId,bId],i)=>{
              const a=nodes.find(n=>n.id===aId), b=nodes.find(n=>n.id===bId);
              if(!a||!b) return null;
              const pa=nodePos(a), pb=nodePos(b);
              const sameRow = a.row === b.row;  // aとbはnodeオブジェクト
              const midY=(pa.y+BOX_H/2+pb.y-BOX_H/2)/2;
              const pathD = sameRow
                ? `M${pa.x+BOX_W/2},${pa.y} L${pb.x-BOX_W/2},${pb.y}`
                : `M${pa.x},${pa.y+BOX_H/2} L${pa.x},${midY} L${pb.x},${midY} L${pb.x},${pb.y-BOX_H/2}`;
              return (
                <g key={i} style={{cursor:"pointer"}} onClick={()=>editMode==="connect"&&toggleEdge(aId,bId)}>
                  <path d={pathD}
                    fill="none" stroke="#B8C3D8" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round"/>
                  {/* 削除ハンドル（接続編集モード時） */}
                  {editMode==="connect" && (
                    <g onClick={e=>{e.stopPropagation();toggleEdge(aId,bId);}}>
                      <circle cx={(pa.x+pb.x)/2} cy={midY} r={8} fill={C.bgCard} stroke={C.critical} strokeWidth={1}/>
                      <text x={(pa.x+pb.x)/2} y={midY} textAnchor="middle" dominantBaseline="middle" fontSize={10} fill={C.critical}>✕</text>
                    </g>
                  )}
                </g>
              );
            })}
            </g>

            {/* connectFrom プReview */}
            {connectFrom && editMode==="connect" && (()=>{
              const fn=nodes.find(n=>n.id===connectFrom);
              if(!fn) return null;
              const p=nodePos(fn);
              return <circle cx={p.x} cy={p.y} r={BOX_W/2+4} fill="none" stroke={C.human} strokeWidth={2} strokeDasharray="4 2" opacity={0.7}/>;
            })()}

            {/* Nodes（エッジより後に描画して常に上レイヤー） */}
            <g>
            {nodes.map(n=>{
              const {x,y}=nodePos(n);
              const bx=x-BOX_W/2, by=y-BOX_H/2;
              const isSelected=selectedId===n.id;
              const isConnectFrom=connectFrom===n.id;
              const hasName = !!n.name;
              const lines=n.label.split("\n");
              // 名前ありの場合はRole nameを上段に小さく、名前を下段に表示
              const fillColor = isSelected ? "#E4EBFD" : (hasName ? "#FFFFFF" : "#F5F8FC");
              const strokeColor = isSelected ? NX.accent : isConnectFrom ? "#22A06B" : (hasName ? "#B8C3D8" : "#DCE3EE");
              const roleColor = isSelected ? NX.pm : (hasName ? NX.weak : "#7A86A0");
              const nameColor = isSelected ? NX.pm : (hasName ? NX.text : "#7A86A0");
              return (
                <g key={n.id} style={{cursor:"pointer"}} onClick={()=>handleNodeClick(n)}>
                  {(isSelected||isConnectFrom) && <rect x={bx-4} y={by-4} width={BOX_W+8} height={BOX_H+8} rx={20} fill="none" stroke={isConnectFrom?C.thing:C.human} strokeWidth={1.5} strokeDasharray="4 2" opacity={0.8}/>}
                  <rect x={bx} y={by} width={BOX_W} height={BOX_H} rx={16}
                    fill={fillColor}
                    stroke={strokeColor}
                    strokeWidth={isSelected||isConnectFrom?2:1.25}/>
                  {/* 確認事項マーカー（n.hasNote）
                      現状: 右パネルから手動でON/OFF
                      将来: Semantic Space（Slack/メール/議事メモ/Jira等のMCP連携）が
                      このロールに紐づく会話・Taskの停滞（ボトルネック化）を検知した際に
                      Ghostが自動でON にする設計。手動トグルは検知ロジック実装までの代替手段。 */}
                  {n.hasNote && (
                    <g>
                      <circle cx={bx+BOX_W-12} cy={by+12} r={8} fill={NX.accent}/>
                      <text x={bx+BOX_W-12} y={by+12} textAnchor="middle" dominantBaseline="middle" fontSize={11} fontWeight={700} fill="#fff">?</text>
                    </g>
                  )}
                  {n.isVendor && (
                    <g>
                      <rect x={bx+BOX_W-52} y={by+BOX_H-24} width={44} height={17} rx={8.5} fill="#FDE7E4"/>
                      <text x={bx+BOX_W-30} y={by+BOX_H-15.5} textAnchor="middle" dominantBaseline="middle" fontSize={10} fontWeight={600} fontFamily={FONT} fill="#B42318">Vendor</text>
                    </g>
                  )}
                  {hasName ? (() => {
                    // Role nameを折り返し（最大8文字程度で改行、最大2 rows)
                    // English: wrap on word boundaries (max ~17 chars per line, max 2 rows)
                    const roleWords = lines.join(" ").split(/\s+/).filter(Boolean);
                    const maxCharsPerLine = 15;
                    let roleLines = [""];
                    roleWords.forEach(w => {
                      const cur = roleLines[roleLines.length-1];
                      if (!cur) roleLines[roleLines.length-1] = w;
                      else if ((cur + " " + w).length <= maxCharsPerLine) roleLines[roleLines.length-1] = cur + " " + w;
                      else roleLines.push(w);
                    });
                    if (roleLines.length > 2) roleLines = [roleLines[0], roleLines.slice(1).join(" ")];
                    const roleLineH = 13;
                    const roleStartY = by + BOX_H*0.27 - (roleLines.length-1)*roleLineH/2;
                    return (
                      <>
                        {roleLines.map((rl,ri)=>(
                          <text key={ri} x={x} y={roleStartY+ri*roleLineH} textAnchor="middle" dominantBaseline="middle"
                            fontSize={11} fontFamily={FONT} fontWeight={500} fill={roleColor}>
                            {rl}
                          </text>
                        ))}
                        <text x={x} y={by+BOX_H*0.62} textAnchor="middle" dominantBaseline="middle"
                          fontSize={15} fontFamily={FONT} fontWeight={600} fill={nameColor}>
                          {n.name}
                        </text>
                      </>
                    );
                  })() : (
                    lines.map((line,li)=>{
                      const totalH=lines.length*16, startY=y-totalH/2+16*0.5;
                      return (
                        <text key={li} x={x} y={startY+li*16}
                          textAnchor="middle" dominantBaseline="middle"
                          fontSize={12} fontFamily={FONT}
                          fontWeight={isSelected?600:500}
                          fill={isSelected?NX.pm:"#7A86A0"}>{line}</text>
                      );
                    })
                  )}
                  {/* 移動ボタン（選択時） */}
                  {isSelected && !editMode && [
                    {dr:-1,dc:0,label:"↑",dx:0,dy:-BOX_H/2-14},
                    {dr:1, dc:0,label:"↓",dx:0,dy:BOX_H/2+14},
                    {dr:0, dc:-1,label:"←",dx:-BOX_W/2-14,dy:0},
                    {dr:0, dc:1, label:"→",dx:BOX_W/2+14,dy:0},
                  ].map(({dr,dc,label,dx,dy})=>(
                    <g key={label} onClick={e=>{e.stopPropagation();moveNode(n.id,dr,dc);}}>
                      <circle cx={x+dx} cy={y+dy} r={12} fill="#fff" stroke={NX.accent} strokeWidth={1.5}/>
                      <text x={x+dx} y={y+dy} textAnchor="middle" dominantBaseline="middle" fontSize={13} fill={NX.accent}>{label}</text>
                    </g>
                  ))}
                </g>
              );
            })}
            </g>
          </svg>
        </div>
      </div>

      {/* 右パネル */}
      <div style={{width:selectedNode?340:0,minWidth:selectedNode?340:0,overflow:"hidden",borderLeft:`1px solid ${NX.line}`,background:"#fff",display:"flex",flexDirection:"column",flexShrink:0,transition:"width 0.2s ease,min-width 0.2s ease"}}>
        {selectedNode && (
          <div style={{width:340,display:"flex",flexDirection:"column",height:"100%",overflow:"hidden"}}>
            {/* パネルヘッダー */}
            <div style={{padding:"18px 22px",borderBottom:`1px solid ${C.border}`,flexShrink:0,display:"flex",alignItems:"center",gap:8}}>
              <div style={{flex:1}}>
                <div style={{fontSize:11,color:C.textWeak,fontFamily: FONT,letterSpacing:"0.06em",fontWeight:600,textTransform:"uppercase",marginBottom:4}}>Role definition</div>
                <div style={{fontSize:17,fontWeight:700,color:NX.text,lineHeight:1.3}}>{selectedNode.label.replace(/\n/g," ")}</div>
              </div>
              <button onClick={()=>setSelectedId(null)} style={{background:"none",border:"none",cursor:"pointer",color:C.textWeak,fontSize:16,padding:3}}>✕</button>
            </div>

            <div style={{flex:1,overflowY:"auto",padding:"18px 22px",display:"flex",flexDirection:"column",gap:18}}>

              {/* Role name */}
              <div>
                <label style={{fontSize:11,fontWeight:600,color:NX.weak,letterSpacing:"0.06em",textTransform:"uppercase",display:"block",marginBottom:6}}>Role name</label>
                <input value={selectedNode.label.replace(/\n/g," ")}
                  onChange={e=>updateNode(selectedNode.id,"label",e.target.value)}
                  style={{width:"100%",padding:"10px 12px",border:`1px solid ${NX.line}`,borderRadius:12,fontSize:14,color:NX.text,background:"#F5F8FC",outline:"none",boxSizing:"border-box"}}/>
              </div>

              {/* Assignee name */}
              <div>
                <label style={{fontSize:11,fontWeight:600,color:NX.weak,letterSpacing:"0.06em",textTransform:"uppercase",display:"block",marginBottom:6}}>Assignee name</label>
                <input value={selectedNode.name||""}
                  onChange={e=>updateNode(selectedNode.id,"name",e.target.value)}
                  placeholder="e.g. Taro Yamada"
                  style={{width:"100%",padding:"10px 12px",border:`1px solid ${NX.line}`,borderRadius:12,fontSize:14,color:NX.text,background:"#F5F8FC",outline:"none",boxSizing:"border-box"}}/>
              </div>

              {/* Vendor判定 */}
              <div>
                <label style={{display:"flex",alignItems:"center",gap:7,cursor:"pointer"}}>
                  <input type="checkbox" checked={!!selectedNode.isVendor}
                    onChange={e=>updateNode(selectedNode.id,"isVendor",e.target.checked)}
                    style={{width:14,height:14,accentColor:C.critical,cursor:"pointer"}}/>
                  <span style={{fontSize:13,color:C.textMid,fontWeight:500}}>External vendor role</span>
                </label>
              </div>

              {/* 確認事項フラグ */}
              <div>
                <label style={{display:"flex",alignItems:"center",gap:7,cursor:"pointer"}}>
                  <input type="checkbox" checked={!!selectedNode.hasNote}
                    onChange={e=>updateNode(selectedNode.id,"hasNote",e.target.checked)}
                    style={{width:14,height:14,accentColor:C.human,cursor:"pointer"}}/>
                  <span style={{fontSize:13,color:C.textMid,fontWeight:500}}>Open issue</span>
                </label>
              </div>

              {/* 層・Column位置 */}
              <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:10}}>
                <div>
                  <label style={{fontSize:11,fontWeight:600,color:NX.weak,letterSpacing:"0.06em",textTransform:"uppercase",display:"block",marginBottom:6}}>Layer (row)</label>
                  <div style={{display:"flex",alignItems:"center",gap:6}}>
                    <button onClick={()=>moveNode(selectedNode.id,-1,0)} style={{padding:"5px 12px",border:`1px solid ${NX.line}`,borderRadius:999,background:"#fff",cursor:"pointer",color:C.textMid,fontSize:14}}>↑</button>
                    <span style={{fontSize:15,fontWeight:600,color:C.text,minWidth:20,textAlign:"center"}}>{selectedNode.row}</span>
                    <button onClick={()=>moveNode(selectedNode.id,1,0)} style={{padding:"5px 12px",border:`1px solid ${NX.line}`,borderRadius:999,background:"#fff",cursor:"pointer",color:C.textMid,fontSize:14}}>↓</button>
                  </div>
                </div>
                <div>
                  <label style={{fontSize:11,fontWeight:600,color:NX.weak,letterSpacing:"0.06em",textTransform:"uppercase",display:"block",marginBottom:6}}>Column</label>
                  <div style={{display:"flex",alignItems:"center",gap:6}}>
                    <button onClick={()=>moveNode(selectedNode.id,0,-1)} style={{padding:"5px 12px",border:`1px solid ${NX.line}`,borderRadius:999,background:"#fff",cursor:"pointer",color:C.textMid,fontSize:14}}>←</button>
                    <span style={{fontSize:15,fontWeight:600,color:C.text,minWidth:20,textAlign:"center"}}>{selectedNode.col}</span>
                    <button onClick={()=>moveNode(selectedNode.id,0,1)} style={{padding:"5px 12px",border:`1px solid ${NX.line}`,borderRadius:999,background:"#fff",cursor:"pointer",color:C.textMid,fontSize:14}}>→</button>
                  </div>
                </div>
              </div>

              {/* Scope of work */}
              <div>
                <label style={{fontSize:11,fontWeight:600,color:NX.weak,letterSpacing:"0.06em",textTransform:"uppercase",display:"block",marginBottom:6}}>Scope of work</label>
                <textarea value={selectedNode.scope||""}
                  onChange={e=>updateNode(selectedNode.id,"scope",e.target.value)}
                  placeholder={"· Area of responsibility\n· Boundaries\n· Authority level"}
                  rows={5}
                  style={{width:"100%",padding:"10px 12px",border:`1px solid ${NX.line}`,borderRadius:12,fontSize:14,color:NX.text,background:"#F5F8FC",outline:"none",resize:"vertical",fontFamily:FONT,lineHeight:1.7,boxSizing:"border-box"}}/>
              </div>

              {/* Notes */}
              <div>
                <label style={{fontSize:11,fontWeight:600,color:NX.weak,letterSpacing:"0.06em",textTransform:"uppercase",display:"block",marginBottom:6}}>Notes</label>
                <textarea value={selectedNode.note||""}
                  onChange={e=>updateNode(selectedNode.id,"note",e.target.value)}
                  placeholder="Approval authority, exceptions, cautions, etc."
                  rows={3}
                  style={{width:"100%",padding:"10px 12px",border:`1px solid ${NX.line}`,borderRadius:12,fontSize:14,color:NX.text,background:"#F5F8FC",outline:"none",resize:"vertical",fontFamily:FONT,lineHeight:1.7,boxSizing:"border-box"}}/>
              </div>

              {/* 削除 */}
              <button onClick={()=>deleteNode(selectedNode.id)}
                style={{padding:"10px 0",background:"#fff",color:"#B42318",border:"1px solid #F6CBC5",borderRadius:999,fontFamily:FONT,fontSize:13,cursor:"pointer",marginTop:4}}>
                Delete this role
              </button>
            </div>

            {/* Save */}
            <div style={{padding:"10px 16px",borderTop:`1px solid ${C.border}`,flexShrink:0}}>
              <button onClick={()=>saveDet(selectedNode.id)}
                style={{width:"100%",padding:"12px 0",background:saved[selectedNode.id]?"#22A06B":NX.accent,color:"#fff",border:"none",borderRadius:999,fontFamily:FONT,fontSize:14,fontWeight:600,cursor:"pointer",transition:"background 0.3s"}}>
                {saved[selectedNode.id]?"✓ Saved":"Save definition"}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

// ── Glossary View ──
const GLOSSARY_DATA = {
  "Scope Mgmt": [
    { term:"Project", def:"A temporary endeavor undertaken to create a unique product, service or result." },
    { term:"Project Charter", def:"A document issued by the initiator or sponsor that formally authorizes the project and gives the project manager authority to apply organizational resources." },
    { term:"Project Management Plan", def:"A document describing how the project will be executed, monitored, controlled and closed." },
    { term:"WBS (Work Breakdown Structure)", def:"A hierarchical decomposition of the total scope of work the team will carry out to achieve the project objectives and create the required deliverables." },
    { term:"WBS Dictionary", def:"A document giving detailed deliverable, activity and scheduling information for each WBS component." },
    { term:"Work Package", def:"The lowest-level work defined in the WBS, for which cost and duration are estimated and managed." },
    { term:"Project Scope", def:"The work performed to deliver a product, service or result with the specified features and functions." },
    { term:"Project Scope Statement", def:"A description of the project scope, major deliverables and exclusions." },
    { term:"Output", def:"A product, result or service generated by a process; it may be an input to a successor process." },
    { term:"Result", def:"An output of performing project management processes and activities, including outcomes (e.g. integrated systems, trained staff) and documents (e.g. policies, plans, reports)." },
    { term:"Product", def:"An artifact that is produced, is quantifiable, and can be either an end item or a component item." },
    { term:"Deliverable", def:"Any unique and verifiable product, result or capability required to complete a process, phase or project." },
    { term:"Acceptance", def:"The sponsor or customer's recognition that a deliverable is complete." },
    { term:"Acceptance Criteria", def:"Conditions that must be met before a deliverable is accepted." },
    { term:"Requirement", def:"A condition or capability that a product, service or result must have to satisfy a business need." },
    { term:"Requirements Traceability Matrix", def:"A grid linking product requirements from their origin to the deliverables that satisfy them." },
    { term:"Requirements Documentation", def:"A description of how individual requirements meet the project's business need." },
    { term:"Requirements Management Plan", def:"A component of the management plan documenting how requirements will be analyzed, documented and managed." },
    { term:"Decomposition", def:"A technique that divides project scope and deliverables into smaller, more manageable parts." },
    { term:"Epic", def:"A large body of related work that organizes a group of requirements hierarchically to deliver a specific business outcome." },
    { term:"User Story", def:"A short description of an outcome for a specific user; a promise of a conversation to clarify the details." },
    { term:"Product Backlog", def:"A prioritized list of the features requested by customers." },
    { term:"Backlog", def:"A prioritized list of user-centric requirements that a team maintains for a product." },
    { term:"Business Analysis", def:"Activities that help deliver solutions aligned with business goals and that bring ongoing value to the organization." },
    { term:"Business Analyst", def:"A person who performs business analysis work." },
    { term:"Scope", def:"The sum of the products, services and results to be provided by a project." },
    { term:"Scope Statement", def:"A description of the project scope." },
    { term:"Scope Definition", def:"The work of dividing the project's major deliverables into smaller, manageable components." },
    { term:"Scope Baseline", def:"The approved version of the scope statement, WBS and WBS dictionary; changed only through formal change control and used as a basis for comparison." },
    { term:"Scope Management", def:"The processes for defining and controlling what is and is not included in the project." },
    { term:"Scope Management Plan", def:"A component of the management plan describing how scope will be defined, developed, monitored, controlled and validated." },
    { term:"Product Scope", def:"The features and functions that characterize a product, service or result." },
    { term:"Product Analysis", def:"A scope-definition tool for product-based projects: asking and answering questions about the product to describe its use, characteristics and other aspects." },
    { term:"Upstream Design", def:"Design of policy, concept and requirements in the early stage of a project; the premise for later detailed design and development.", isMetisOriginal:true },
    { term:"Conditional Completion", def:"A state judged \"done\" for convenience while some conditions or issues remain open.", isMetisOriginal:true },
    { term:"Scope Creep", def:"The gradual expansion of the scope of work without formal agreement.", isMetisOriginal:true },
    { term:"Scope Change", def:"A change to the project's scope made through a formal agreement process; this distinguishes it from scope creep.", isMetisOriginal:true },
    { term:"Project Design", def:"Designing in advance how the whole project will run and be structured: organization, schedule and decision-making process.", isMetisOriginal:true },
    { term:"Project Blueprint", def:"Design information that shows the overall picture of how the project is run at a glance.", isMetisOriginal:true },
    { term:"Requirements Definition", def:"Clarifying and agreeing on the functions, performance and constraints to be realized. The core of upstream design; ambiguity or weak agreement here can trigger the collapse of the whole project.", isMetisOriginal:true },
    { term:"Requirement Change", def:"A change to what is required after requirements definition is complete.", isMetisOriginal:true },
  ],
  "Schedule Mgmt": [
    { term:"Project Life Cycle", def:"The series of phases a project passes through from its start to its completion." },
    { term:"Project Phase", def:"A collection of logically related project activities that ends with the completion of one or more deliverables." },
    { term:"Phase Gate", def:"A review at the end of a phase to decide whether to continue, continue with modification, or end the project or program; also called a kill point." },
    { term:"Initiating", def:"Committing the organization to start a project or to move to its next phase." },
    { term:"Schedule Baseline", def:"The approved schedule used to track progress; changed only through formal change control and used for comparison with actuals." },
    { term:"Project Schedule", def:"An output of a schedule model presenting linked activities with planned dates, durations, milestones and resources." },
    { term:"Project Schedule Network Diagram", def:"A diagram showing the logical relationships among schedule activities." },
    { term:"Activity", def:"A distinct, scheduled portion of work performed during the course of a project." },
    { term:"Activity Duration", def:"The time from the start to the finish of a schedule activity, in calendar units." },
    { term:"Activity Duration Estimates", def:"A quantitative assessment of the likely number of time periods required to complete an activity." },
    { term:"Activity Attributes", def:"Attributes of each schedule activity in the activity list, such as codes, predecessors, successors, logical relationships, leads and lags, resource requirements, constraints and assumptions." },
    { term:"Milestone", def:"A significant point or event in a project, program or portfolio." },
    { term:"Milestone Chart", def:"A type of schedule showing planned dates and milestones." },
    { term:"Critical Path", def:"The sequence of activities representing the longest path through a project, which determines the shortest possible duration." },
    { term:"Duration", def:"The total number of work periods required to complete an activity or WBS component, in hours, days or weeks." },
    { term:"Predecessor", def:"A logical dependency used in the precedence diagramming method." },
    { term:"Start Date", def:"A date associated with the start of a schedule activity: actual, planned, forecast, scheduled, early, late, target, baseline or current." },
    { term:"Finish Date", def:"A date associated with the completion of a schedule activity: actual, planned, scheduled, early, late, baseline, target or current." },
    { term:"Schedule Performance Index", def:"A measure of schedule efficiency: earned value (EV) divided by planned value (PV)." },
    { term:"Schedule Variance", def:"A measure of schedule performance: earned value (EV) minus planned value (PV)." },
    { term:"Schedule Compression", def:"Techniques to shorten the schedule duration without reducing project scope." },
    { term:"Timebox", def:"A short, fixed period within which work must be completed." },
    { term:"Timeboxed Scheduling", def:"A time-management technique that limits work to a fixed period and plans only what can be completed in it." },
    { term:"On-Demand Scheduling", def:"A time-management technique that adjusts and assigns resources in real time, when they are needed." },
    { term:"Roadmap", def:"A high-level schedule showing milestones, key events, reviews and decision points." },
    { term:"Release", def:"A set of product components intended to go live together." },
    { term:"Release Plan", def:"A plan identifying the dates, features and outcomes expected across a series of iterations." },
    { term:"Iteration", def:"A timeboxed cycle of developing a product or deliverable in which all the work needed to deliver value is performed." },
    { term:"Sprint", def:"A short period in a project in which a usable, releasable product increment is created." },
    { term:"Schedule Management Plan", def:"A component of the management plan that sets the criteria and activities for developing, monitoring and controlling the schedule." },
    { term:"Schedule Model", def:"A representation of the plan for executing project activities, including durations, dependencies and other planning information." },
    { term:"Critical Path Method", def:"A method to estimate the minimum project duration and determine schedule flexibility along logical network paths." },
    { term:"Gantt Chart", def:"A bar chart of schedule information: activities are listed vertically, dates horizontally, and bars show start, finish and duration." },
    { term:"Kickoff Meeting", def:"A meeting at the start of a project of team members and key stakeholders to set expectations, build shared understanding and begin the work." },
    { term:"Exit Criteria", def:"Conditions for judging that a phase or step is complete.", isMetisOriginal:true },
    { term:"Approval Delay", def:"A state in which obtaining approval takes longer than planned and affects the progress of subsequent work.", isMetisOriginal:true },
    { term:"Process Gate", def:"A checkpoint before a phase transition where meeting the criteria decides whether the next phase may begin.", isMetisOriginal:true },
    { term:"Preparation Phase", def:"The planning and preparation period before a project formally begins.", isMetisOriginal:true },
    { term:"Stretching", def:"A state in which work continues past its intended end or break point without any clear cut-off.", isMetisOriginal:true },
    { term:"Phase Zero", def:"The concept and preparation stage before a project formally starts.", isMetisOriginal:true },
  ],
  "Cost Mgmt": [
    { term:"EVM (Earned Value Management)", def:"A methodology that combines scope, schedule, cost and resource measures to assess project performance and progress." },
    { term:"Earned Value Analysis", def:"An analysis using measures tied to scope, schedule and cost to judge cost and schedule performance." },
    { term:"Cost Baseline", def:"The approved time-phased project budget excluding management reserves; changed only through formal change control and used for comparison with actuals." },
    { term:"Cost Management Plan", def:"A component of the management plan describing how costs will be planned, structured and controlled." },
    { term:"Cost Estimate", def:"An approximation of the cost needed to complete the project." },
    { term:"Cost Performance Index", def:"A measure of the cost efficiency of budgeted resources: earned value (EV) divided by actual cost (AC)." },
    { term:"Cost Variance", def:"The budget surplus or deficit at a point in time: earned value (EV) minus actual cost (AC)." },
    { term:"Actual Cost", def:"The cost incurred in performing work during a given period." },
    { term:"Activity Cost", def:"The cost of completing an individual scheduled activity." },
    { term:"Contingency Reserve", def:"Time or money allocated within the schedule or cost baseline for known risks, using active response strategies." },
    { term:"Management Reserve", def:"Budget or schedule held outside the performance measurement baseline for management control, for unforeseen work within project scope." },
    { term:"Performance Measurement Baseline", def:"The integrated scope, schedule and cost baseline used as the reference for managing, measuring and controlling execution." },
    { term:"Basis of Estimates", def:"Supporting documentation outlining the details used to develop an estimate, such as assumptions, constraints, level of detail, ranges and confidence." },
    { term:"Analogous Estimating", def:"Estimating duration or cost from historical data of similar activities or projects." },
    { term:"Bottom-Up Estimating", def:"Estimating duration or cost by aggregating estimates of the lower-level WBS components." },
    { term:"Reserve Analysis", def:"An analytical technique to determine the essential features and relationships of components; used to set reserves for schedule, budget, cost estimates or funding." },
    { term:"Cost-Benefit Analysis", def:"A financial analysis tool for comparing the benefits a project brings with its costs." },
    { term:"Value Engineering", def:"A method of studying the value of a product or service through the relationship of function to cost, aiming to deliver required functions at the lowest cost." },
    { term:"Estimate at Completion", def:"The expected total cost of completing all work: actual cost to date plus the estimate to complete." },
    { term:"Budget at Completion", def:"The sum of all budgets established for the work to be performed." },
    { term:"Parametric Estimating", def:"An estimating method that uses an algorithm on historical data and project parameters to calculate cost or duration." },
    { term:"Estimate to Complete", def:"The expected cost of finishing all the remaining project work." },
    { term:"Three-Point Estimating", def:"Estimating cost or duration, when an individual estimate is uncertain, using the average or weighted average of optimistic, pessimistic and most likely values." },
    { term:"Business Value", def:"The net quantifiable benefit derived from a business endeavor; benefits may be tangible, intangible or both." },
    { term:"Variance Analysis", def:"A technique for determining the cause and degree of difference between the baseline and actual performance." },
  ],
  "Quality Mgmt": [
    { term:"Quality Control", def:"Monitoring the project to meet quality standards and to gain lessons for improving quality." },
    { term:"Quality Report", def:"A project document including quality management issues, recommendations for corrective action, and a summary of quality control findings; it may also include process, project and product improvement proposals." },
    { term:"Quality Policy", def:"A basic principle that governs organizational behavior when the organization builds its systems for quality management." },
    { term:"Inspection", def:"Examining a work product to determine whether it conforms to documented standards." },
    { term:"Verification", def:"Evaluating whether a product, service or result complies with regulations, requirements or specified conditions. Contrast with validation." },
    { term:"Validation", def:"Confirming that a product, service or result meets the needs of the customer and other identified stakeholders. Contrast with verification." },
    { term:"Defect Repair", def:"An intentional activity to modify a nonconforming product or product component." },
    { term:"Corrective Action", def:"An intentional activity that realigns the performance of project work with the project management plan." },
    { term:"Preventive Action", def:"An intentional activity that ensures the future performance of project work is aligned with the project management plan." },
    { term:"Continuous Improvement", def:"An approach to improving the quality of an organization's processes, services and products gradually and constantly." },
    { term:"Reliability", def:"The ability of a deliverable or service to work as expected, without trouble, under normal conditions." },
    { term:"Affinity Diagram", def:"A technique that groups many ideas for review and analysis." },
    { term:"Review", def:"A systematic process of evaluating a product, service, process, document, information or performance and providing feedback." },
    { term:"Specification", def:"A precise statement of the needs to be satisfied and the essential characteristics required." },
    { term:"PDCA Cycle", def:"A cycle of Plan, Do, Check and Act designed to promote continuous improvement; also called the Deming cycle." },
    { term:"PDSA Cycle", def:"An iterative method similar to PDCA for process improvement: Plan, Do, Study and Act, focused on learning and knowledge generation." },
    { term:"Executing Process Group", def:"The processes performed to complete the work defined in the project management plan to satisfy project requirements." },
    { term:"Process", def:"A systematic series of activities directed toward a result, producing one or more outputs from one or more inputs." },
    { term:"Process Approach", def:"An approach that properly understands and manages interrelated processes when carrying out activities toward an objective." },
    { term:"Quality Assurance", def:"Periodic evaluation of overall project performance to satisfy the project's quality standards." },
    { term:"Quality Management Plan", def:"A component of the management plan describing how policies, procedures and guidelines will be implemented to meet quality objectives." },
    { term:"Quality Metrics", def:"A description of a project or product attribute and how it will be measured." },
    { term:"Quality Requirement", def:"A condition or capability used to confirm that resulting quality attributes are acceptable and to evaluate conformance." },
    { term:"Critical Thinking", def:"A way of thinking that analyzes information objectively and logically and solves problems from multiple viewpoints." },
    { term:"Critical Analysis", def:"An analysis that objectively examines given information or claims and reasons about their content and grounds." },
  ],
  "Resource Mgmt": [
    { term:"Project Team", def:"A group of people who perform the project work and support the project manager in achieving the project objectives." },
    { term:"Project Organization Chart", def:"A document illustrating the project team members and their interrelationships for a specific project." },
    { term:"RACI Chart", def:"A common form of responsibility assignment matrix that defines stakeholder involvement as Responsible, Accountable, Consulted or Informed." },
    { term:"Responsibility Assignment Matrix", def:"A grid showing the project resources assigned to each work package." },
    { term:"Team Charter", def:"A document recording the team's purpose, agreements and operating guidelines; it sets clear expectations for acceptable behavior." },
    { term:"Ground Rules", def:"Expectations about acceptable behavior by project team members." },
    { term:"Scrum Team", def:"In Scrum, a team of specialists focused on a single goal (the product goal)." },
    { term:"Scrum Master", def:"The person in the Scrum team who facilitates and coordinates, helping everyone understand Scrum theory and practice." },
    { term:"Development Team", def:"The part of the Scrum team that creates a usable increment in each sprint." },
    { term:"Virtual Team", def:"A group of people with a shared goal who work in different locations and interact mainly through phone and electronic communication tools." },
    { term:"Interpersonal Skills", def:"Skills used to build and maintain relationships with other people." },
    { term:"Coaching", def:"A process that helps individuals or teams reach their full potential and achieve specific goals." },
    { term:"Mentoring", def:"A process in which an experienced person (mentor) guides, advises and supports a mentee seeking career or personal growth." },
    { term:"Continuous Learning", def:"A process by which individuals and organizations constantly update and improve their knowledge, skills and abilities." },
    { term:"Center of Excellence", def:"An internal group or unit that gathers and shares knowledge, skills, leadership and best practices in a specialty or key business area to raise organization-wide capability." },
    { term:"Model", def:"An abstract or simplified representation of a system, phenomenon, process or concept." },
    { term:"Resource", def:"Team members and all materials needed to complete the project." },
    { term:"Resource Smoothing", def:"A resource optimization technique that uses free and total float to adjust resources without affecting the critical path." },
    { term:"Resource Calendar", def:"A calendar of working days and shifts when each resource is available." },
    { term:"Resource Optimization", def:"Techniques that adjust activity start and finish dates to balance resource demand and supply." },
    { term:"Acquire Resources", def:"The process of obtaining the team members, facilities, equipment, materials and supplies needed to complete the work." },
    { term:"Resource Leveling", def:"A resource optimization technique that adjusts the project schedule to optimize resource allocation; it may affect the critical path." },
    { term:"Resource Management Plan", def:"A component of the management plan describing how project resources will be acquired, allocated, monitored and controlled." },
    { term:"Directive Leadership", def:"A leadership style in which the leader gives the team clear instructions and guidance." },
    { term:"Supportive Leadership", def:"A leadership style that focuses on the team's needs, actively supports it and aims to draw out its full capability." },
    { term:"Systems Engineering", def:"An interdisciplinary approach to the design, integration, management and life cycle of complex systems." },
    { term:"Systems Thinking", def:"A way of thinking that takes a holistic view of the organization to deal effectively with complex phenomena." },
    { term:"Systems Analysis", def:"The process of identifying problems in a system and analyzing and evaluating their solutions." },
    { term:"Six Sigma", def:"A comprehensive and flexible system for achieving, sustaining and maximizing business success by understanding customer needs, statistically analyzing fact-based data and reinventing business processes." },
    { term:"Emotional Intelligence", def:"The ability to identify, assess and manage one's own and others' personal emotions and the emotions of groups." },
    { term:"Governance", def:"A framework, through established policies, practices and other related documents, for setting and realizing an organization's direction." },
    { term:"Value Delivery System", def:"A collection of strategic business activities aimed at building, sustaining and developing an organization." },
    { term:"Kanban Board", def:"A visualization tool that shows work in progress and identifies bottlenecks and overallocation, so the team can optimize its workflow." },
    { term:"Kanban", def:"A project management method oriented to continuous delivery; it visualizes the workflow and limits work in progress to cut overload and waste." },
    { term:"Skill Mismatch", def:"A state in which an assignee's abilities do not match the skills the role requires.", isMetisOriginal:true },
    { term:"Organizational Change", def:"A change to the project's organization or division of roles, including replacing people and revising areas of responsibility.", isMetisOriginal:true },
    { term:"Responsibility Boundary", def:"The line that separates who is responsible for what across organizations or assignees.", isMetisOriginal:true },
    { term:"Knowledge Bottleneck", def:"A person-dependent state in which knowledge and experience concentrate in one person, and judgment or work stalls without them.", isMetisOriginal:true },
    { term:"Matrix Organization", def:"An organization in which members belong to several managers and chains of command at once, such as a functional department and a project; reporting lines run both vertically (function) and horizontally (project).", isMetisOriginal:true },
  ],
  "Procurement Mgmt": [
    { term:"Cost-Reimbursable Contract", def:"A contract type under which payment is based on actual expenses related to the work or project." },
    { term:"Time and Material Contract", def:"A hybrid of a fixed-price contract and a cost-reimbursable contract." },
    { term:"Practice", def:"A type of professional or management activity that contributes to the execution of a process and may employ several techniques and tools." },
    { term:"Performing Organization", def:"The organization that hosts or supports the project, or provides resources or funding." },
    { term:"Business Case", def:"A document summarizing the findings of an economic feasibility study; used to establish the validity of benefits when the selected components are not well defined." },
    { term:"Just-in-Time", def:"A system or management method in production that supplies the needed parts and materials only when needed and in the needed quantity." },
    { term:"Lean Production", def:"A production management method that originated in the Toyota Production System and aims to eliminate waste and maximize efficiency." },
    { term:"Procurement Strategy", def:"The approach used to decide how the project will be delivered and which types of legally binding contract will be used to achieve the desired results." },
    { term:"Procurement Documents", def:"All documents used in signing, performing and closing a contract; they may include documents from before the project started." },
    { term:"Procurement Management Plan", def:"A component of the management plan describing how the project team will obtain goods and services from outside the performing organization." },
    { term:"Request for Proposal", def:"A type of procurement document used to request proposals from prospective sellers of products or services." },
    { term:"Supplier", def:"A person, company or organization that provides goods or services to the market; also called a vendor." },
    { term:"Tool", def:"Something tangible, such as a template or software program, used when performing an activity to produce a product or result." },
    { term:"Make-or-Buy Analysis", def:"The process of collecting and organizing data on product requirements and analyzing it against available options such as buying or producing in-house." },
  ],
  "Risk Mgmt": [
    { term:"Risk Register", def:"A repository in which the outputs of risk management processes are recorded." },
    { term:"Risk Log", def:"A document or tool used to identify and assess risks, monitor them and track the responses." },
    { term:"Risk Management Plan", def:"A component of the project, program or portfolio management plan describing how risk management activities will be structured and performed." },
    { term:"Risk Identification", def:"Finding risks that may affect the project and documenting the characteristics of each risk." },
    { term:"Identify Risks", def:"The process of identifying individual project risks and sources of overall project risk and documenting their characteristics." },
    { term:"Risk Response Plan", def:"A plan to reduce threats to achieving project objectives and to increase the likelihood of opportunities." },
    { term:"Risk Appetite", def:"The degree to which an organization or individual actively accepts uncertainty in expectation of a reward." },
    { term:"Risk Breakdown Structure", def:"A hierarchical representation of potential sources of risk." },
    { term:"Probability and Impact Matrix", def:"A grid mapping the probability of each risk occurring against its impact on objectives." },
    { term:"Contingency", def:"An event or occurrence that could affect the execution of a project; it may be accommodated with a reserve." },
    { term:"Assumption", def:"A factor in the planning process considered to be true, real or certain without proof or demonstration." },
    { term:"Constraint", def:"A limiting factor that affects the execution of a project, program, portfolio or process." },
    { term:"Qualitative Risk Analysis", def:"Analyzing risks qualitatively and prioritizing them by their effect on project objectives." },
    { term:"Quantitative Risk Analysis", def:"Measuring risks numerically and estimating their effect on project objectives." },
    { term:"Trigger Condition", def:"An event or situation indicating that a risk is about to occur." },
    { term:"Cause-and-Effect Diagram", def:"A decomposition technique that helps trace an undesirable effect back to its root cause." },
    { term:"Statistical Sampling", def:"Choosing part of a population for inspection." },
    { term:"Escalation", def:"Reporting an issue or risk to a higher authority, and asking for a decision, when it cannot be resolved with on-site authority.", isMetisOriginal:true },
    { term:"Escalation Line", def:"The route of escalation that defines to whom, and in what order, issues and risks should be reported.", isMetisOriginal:true },
    { term:"Silent Risk", def:"A risk that exists latently but has not surfaced and has been raised as a problem by no one.", isMetisOriginal:true },
    { term:"Risk Buffering", def:"Reflecting anticipated risks in the plan in advance.", isMetisOriginal:true },
    { term:"Risk Management", def:"A series of management activities that identify and analyze risks and take countermeasures.", isMetisOriginal:true },
  ],
  "Communication Mgmt": [
    { term:"Communications Management Plan", def:"A component of the project, program or portfolio management plan describing when, by whom and how project communications will be administered." },
    { term:"Communication Methods", def:"Systematic procedures, techniques or processes used to transfer information among project stakeholders." },
    { term:"Information Radiator", def:"A visual or physical display of information placed so that others in the organization can share knowledge in a timely way." },
    { term:"Progress Report", def:"A report of the work performed over a period of time." },
    { term:"Dashboard", def:"A set of charts and graphs showing progress or performance against important project measures." },
    { term:"Task Board", def:"A visual representation of the progress of planned work in which everyone can see the status of each task." },
    { term:"Active Listening", def:"A process of attentively hearing what the other person says, understanding it and feeding that understanding back to them." },
    { term:"Issue Log", def:"A project document where information about issues is recorded and monitored." },
    { term:"Tacit Knowledge", def:"Personal knowledge, such as beliefs, experience and insights, that is difficult to articulate or share." },
    { term:"Explicit Knowledge", def:"Knowledge that can be codified using symbols such as words, numbers and pictures." },
    { term:"Project Documents", def:"Documents and records of all information related to planning, executing, monitoring and closing the project." },
    { term:"Project Management Information System", def:"An information system of tools and techniques used to gather, integrate and distribute the outputs of project management processes." },
    { term:"Retrospective Meeting", def:"A meeting to discuss the effectiveness of the work and plan ways to improve quality and effectiveness." },
    { term:"Change", def:"A transformation or modification of an organization's goals, processes or technology." },
    { term:"Configuration Management Plan", def:"A component of the management plan describing how project artifacts subject to configuration control will be identified and controlled." },
    { term:"Knowledge Management", def:"The process of systematically managing the creation, sharing, use and retention of knowledge within an organization." },
    { term:"Knowledge Areas", def:"The management areas of integration, scope, schedule, cost, quality, resources, communications, risk, procurement and stakeholders." },
    { term:"Coordination Meeting", def:"A short, regular meeting to coordinate upcoming planned work, inspect progress toward the iteration goal and adapt the iteration backlog as needed." },
    { term:"Communication Line", def:"An organizational route for sharing information and consulting.", isMetisOriginal:true },
    { term:"Information Concentration", def:"A state in which information gathers unevenly in particular people or organizations.", isMetisOriginal:true },
    { term:"Information Asymmetry", def:"A state in which information is not shared evenly among stakeholders and exists unevenly.", isMetisOriginal:true },
    { term:"Information Dispersion", def:"A state in which information is scattered across multiple places or people and is hard to grasp in one place.", isMetisOriginal:true },
    { term:"Communication Gap Risk", def:"The risk that necessary information is not conveyed to the stakeholders who need it.", isMetisOriginal:true },
    { term:"Knowledge Management (Metis)", def:"Activities that systematically manage knowledge accumulated in an organization from the viewpoints of creation, sharing, use and retention.", isMetisOriginal:true },
    { term:"Report Line", def:"The route showing who has reporting duties or command relationships to whom.", isMetisOriginal:true },
  ],
  "Stakeholder Mgmt": [
    { term:"Stakeholder", def:"An individual, group or organization that may affect, be affected by, or perceive itself to be affected by a decision, activity or outcome of a project, program or portfolio." },
    { term:"Stakeholder Engagement Plan", def:"A component of the management plan identifying the strategies and actions needed to promote productive involvement of stakeholders in decision-making and execution." },
    { term:"Stakeholder Register", def:"A project document used to identify, assess and classify project stakeholders." },
    { term:"Stakeholder Analysis", def:"A technique of systematically gathering and analyzing quantitative and qualitative information to decide whose interests to take into account throughout the project." },
    { term:"Project Sponsor", def:"An individual or group that provides resources and support for the project, program or portfolio and is accountable for enabling success." },
    { term:"Project Manager", def:"The person assigned by the performing organization to lead the team responsible for achieving the project objectives." },
    { term:"Project Leader", def:"A person who helps the project team achieve the project objectives, mainly by coordinating the project work." },
    { term:"Formal Authority", def:"The power to change others' behavior using the authority granted by the organization." },
    { term:"Expert Authority", def:"The power to change others' behavior using one's knowledge or expertise." },
    { term:"Conflict", def:"A state of tension or disagreement arising from differences in opinions, goals or values among individuals or groups." },
    { term:"ADKAR Model", def:"A change management framework built around the five sequential steps an individual goes through during organizational change: Awareness, Desire, Knowledge, Ability and Reinforcement." },
    { term:"Change Management", def:"The process of effectively managing and introducing changes to an organization's goals, processes and technology." },
    { term:"Strategic Plan", def:"A high-level document describing the organization's vision and mission and the approach to achieving them, including specific goals and objectives for the period covered." },
    { term:"Enterprise Environmental Factors", def:"Conditions, not under the team's direct control, that influence, constrain or direct a project, program or portfolio." },
    { term:"Organizational Process Assets", def:"Plans, processes, documents and knowledge repositories specific to and used by the performing organization." },
    { term:"Project Management Body of Knowledge", def:"A term for the knowledge within the profession of project management." },
    { term:"Project Management", def:"The application of knowledge, skills, tools and techniques to project activities to meet the project requirements." },
    { term:"Stakeholder Engagement Assessment Matrix", def:"A tool for evaluating stakeholders' interest and power and formulating appropriate engagement strategies." },
    { term:"Lessons Learned", def:"Knowledge gained from a project about how it was approached, or should be approached in future, to improve future performance." },
    { term:"Lessons Learned Register", def:"A project document used to record knowledge gained during the project so it can be used in the current project and entered in the lessons learned repository." },
    { term:"Lessons Learned Repository", def:"A store of historical information about lessons learned from projects." },
    { term:"Benefit", def:"A gain or value obtained from an action, decision, project or investment." },
    { term:"Benefits Management Plan", def:"A document defining the processes for creating, maximizing and sustaining the benefits from a project or program." },
    { term:"Change Control", def:"The process of identifying, documenting, and approving or rejecting changes to project documents, deliverables or baselines." },
    { term:"Change Control Board", def:"A formally chartered group responsible for reviewing, evaluating, approving, deferring or rejecting changes to the project and recording and communicating those decisions." },
    { term:"Change Control System", def:"A set of procedures describing how modifications to project deliverables and documents are managed and controlled." },
    { term:"Change Management Plan", def:"A component of the management plan that establishes the change control board, documents its authority and describes how changes will be controlled." },
    { term:"Change Request", def:"A formal proposal to modify a document, deliverable or baseline." },
    { term:"Change Log", def:"A comprehensive list of changes submitted during the project and their current status." },
    { term:"Benchmarking", def:"Comparing actual or planned products, processes and practices with those of comparable organizations to identify best practices, generate improvement ideas and provide a basis for measuring performance." },
    { term:"Benchmark", def:"A technique that generates ideas for quality improvement by comparing with past internal and external characteristics and deliverables." },
    { term:"Operations", def:"Regular, repetitive work that an enterprise or organization performs day to day." },
    { term:"Tailoring", def:"Determining the appropriate combination of processes, inputs, tools, techniques, outputs and life cycle phases to manage a project." },
    { term:"Portfolio", def:"Projects, programs, sub-portfolios and operations managed as a group to achieve strategic objectives." },
    { term:"Program", def:"Related projects, subprograms and program activities managed in a coordinated way to obtain benefits not available from managing them individually." },
    { term:"Program Management", def:"Applying knowledge, skills and principles to a program to achieve its objectives and obtain benefits and control not available from managing its components individually." },
    { term:"Develop Project Plan", def:"Combining the results of other planning processes into a consistent, coherent project plan." },
    { term:"Execute Project Plan", def:"Performing the activities defined in the project plan." },
    { term:"Project Plan", def:"A document that coordinates and integrates all project plans and guides project plan execution and control." },
    { term:"Decision Maker", def:"The person who makes the final judgment or approval in a project.", isMetisOriginal:true },
    { term:"Decision Path", def:"The flow or approval route in an organization through which decisions are made.", isMetisOriginal:true },
    { term:"Decision Route", def:"The path of the decision-making process for a specific theme.", isMetisOriginal:true },
    { term:"Approval Authority", def:"The authority to approve or sign off; defines who can approve up to what scope.", isMetisOriginal:true },
    { term:"Approval Scheme", def:"The organizational procedures and rules for obtaining approval, including the hierarchy and order of approvers.", isMetisOriginal:true },
    { term:"Pre-Agreement", def:"Aligning stakeholders' understanding of purpose, scope and so on before the project starts.", isMetisOriginal:true },
    { term:"Stakeholder Dynamics", def:"Changes in the power relations among stakeholders as the project progresses.", isMetisOriginal:true },
    { term:"Hub Person", def:"A person who plays a central role connecting people and information inside and outside the organization, often independent of formal titles.", isMetisOriginal:true },
    { term:"Power Map", def:"A relationship diagram visualizing each party's voice and influence on an axis separate from the org chart.", isMetisOriginal:true },
    { term:"Key Person", def:"An important person who greatly influences the success of the project; not necessarily the one with the highest title.", isMetisOriginal:true },
  ],
  "Development Mgmt": [
    { term:"Agile", def:"A term used to describe a mindset of the values and principles set forth in the Agile Manifesto." },
    { term:"Development Approach", def:"A method used to create and evolve the product, service or result during the project life cycle: predictive, iterative, incremental, agile or hybrid." },
    { term:"Predictive Development Approach", def:"A linear approach along the timeline; waterfall is a typical example." },
    { term:"Incremental Development Approach", def:"An approach that builds and evolves deliverables gradually, step by step." },
    { term:"Hybrid Approach", def:"A development approach combining two or more agile and non-agile elements, producing a non-agile end result." },
    { term:"Scrum", def:"A framework used mainly in software development that produces output by repeating short cycles of work and verification." },
    { term:"Increment", def:"A concrete, incremental step toward the product goal, and the sum of such steps. Each increment is thoroughly verified so that all increments work together." },
    { term:"Iteration Planning", def:"A meeting at the start of each iteration to plan the work to be performed in it." },
    { term:"Iteration Backlog", def:"The developers' plan: the work developers will do in the sprint to achieve the sprint goal, reflected in real time." },
    { term:"Iteration Retrospective", def:"A meeting at the end of each sprint in which the agile team discusses the sprint's effectiveness and plans ways to improve quality and effectiveness." },
    { term:"Iteration Review", def:"A meeting to inspect the outcome of the iteration and decide on future adaptation; the team shows the results to key stakeholders and discusses progress toward the product goal." },
    { term:"Adaptive Development Approach", def:"A development approach in which uncertainty and variability of requirements are high and requirements may change throughout the project." },
    { term:"Adaptive Life Cycle", def:"An iterative or incremental project life cycle." },
    { term:"Story Points", def:"A unit used to estimate the relative effort required to implement a user story." },
    { term:"Story Map", def:"A visual model of all the features and functions desired for a product, helping the team see what is being built and why." },
    { term:"Slack", def:"The amount of time a task can be delayed in the schedule." },
    { term:"Flow", def:"A measure of the efficiency of the flow of work through a given process or framework." },
    { term:"Flowchart", def:"A diagram showing the inputs, process actions and outputs of one or more processes in a system." },
    { term:"Float", def:"The amount of time a task can be delayed in the schedule without delaying other work." },
    { term:"Planned Value", def:"The authorized budget assigned to scheduled work." },
    { term:"Planning Poker", def:"A game-style estimating technique a team uses to estimate effort or relative size of tasks and to prioritize." },
    { term:"Retrospective", def:"A meeting to discuss the effectiveness of activities and plan ways to improve quality and effectiveness." },
    { term:"Brainstorming", def:"A technique for generating ideas or solutions on a specific problem through group discussion; quantity of ideas is prioritized over judging them." },
    { term:"Velocity", def:"A measure of a team's productivity: the amount of deliverables produced, validated and accepted in a predefined period." },
    { term:"Prototype", def:"A trial model for checking operation before building the expected product; working models give early feedback on requirements." },
    { term:"Prompt List", def:"A list for comprehensively and quickly identifying and extracting risks and problems, their sources, or ideas for solutions; used in risk assessment and quality assurance." },
    { term:"Baseline", def:"The approved version of a work product; changed only through formal change control and used as the reference for comparison with actuals." },
    { term:"Crashing", def:"A schedule compression technique that shortens duration by adding resources while keeping the cost increase to a minimum." },
    { term:"Fast Tracking", def:"A schedule compression technique in which activities or phases normally done in sequence are performed in parallel for at least part of their duration." },
    { term:"Feature", def:"A set of related requirements or functions that provides value to the organization." },
    { term:"Dual Concern Model", def:"A framework used to understand strategies in interpersonal conflict management and negotiation." },
    { term:"Nominal Group Technique", def:"A technique that adds a voting process to brainstorming, used to rank the ideas most useful for further brainstorming or prioritization." },
    { term:"Planning Process Group", def:"The processes required to establish the project scope, refine the objectives and define the course of action to attain them." },
    { term:"Work Effort", def:"The number of labor units required to complete a schedule activity or WBS component, usually in hours, days or weeks. Contrast with duration." },
    { term:"Work Performance Information", def:"Performance data collected from control processes and analyzed against the management plan components, project documents and other work performance information." },
    { term:"Statement of Work", def:"A narrative description of the products, services or results the project is to deliver." },
    { term:"Artifact", def:"A template, document, output or project deliverable." },
    { term:"Product Management", def:"Integrating people, data, processes and business systems across the whole life cycle to create, maintain and evolve a product or service." },
    { term:"Product Life Cycle", def:"The series of phases representing the evolution of a product, from concept through delivery, growth and maturity to retirement." },
    { term:"Product Owner", def:"The person who maximizes the value of the product and is accountable for the final product." },
    { term:"Lead", def:"The amount of time by which a successor activity can be advanced relative to its predecessor." },
    { term:"Earned Value", def:"A measure of work performed, expressed as the authorized budget for that work." },
    { term:"Burnup Chart", def:"A chart that shows project progress simply and clearly with two axes, work and time: elapsed time runs horizontally from the project start and required work vertically. Completed work is called \"completed story points\"." },
    { term:"Burndown Chart", def:"A chart that shows project progress simply and clearly with two axes, work and time: elapsed time runs horizontally from the project start and required work vertically. Remaining work is called \"remaining story points\"." },
    { term:"Plan for Plan", def:"An activity that designs how to plan before formulating the actual plan.", isMetisOriginal:true },
  ],
};
const GLOSSARY_CATS = Object.keys(GLOSSARY_DATA);
const GL_ACCENT = "#2257F0";

function genId() { return Math.random().toString(36).slice(2,9); }
function initGlossary() {
  // every term gets a fixed number (same number as its node in the Gravity sample); user-added terms continue after the last one
  const idx = getTermIndex(), d={};
  GLOSSARY_CATS.forEach(cat=>{ d[cat]=GLOSSARY_DATA[cat].map(t=>({...t,id:genId(),num:idx[String(t.term).toLowerCase()]?.num ?? null})); });
  let next = Math.max(0, ...getSampleGravityNodes().map(n => n.num || 0));
  GLOSSARY_CATS.forEach(cat=>{ d[cat].forEach(t=>{ if (t.num == null) t.num = ++next; }); });
  return d;
}

function GlossaryView({ focus, canJump, onOpenInGravity }) {
  const [glossary, setGlossary] = useState(initGlossary);
  const [activeCategory, setActiveCategory] = useState(GLOSSARY_CATS[0]);
  const [searchQuery, setSearchQuery] = useState("");
  const [editingId, setEditingId] = useState(null);
  const [editBuf, setEditBuf] = useState({term:"",def:""});
  const [addingNew, setAddingNew] = useState(false);
  const [newBuf, setNewBuf] = useState({term:"",def:""});
  const [deleteConfirm, setDeleteConfirm] = useState(null);
  const [hiId, setHiId] = useState(null);
  // jump-in from Gravity: open that term's category, scroll to it and flash it
  useEffect(() => {
    if (!focus) return;
    const k = String(focus.term || "").toLowerCase();
    for (const cat of GLOSSARY_CATS) {
      const t = (glossary[cat] || []).find(x => String(x.term).toLowerCase() === k);
      if (t) {
        setSearchQuery(""); setActiveCategory(cat); setHiId(t.id);
        setTimeout(() => { document.querySelector(`[data-tid="${t.id}"]`)?.scrollIntoView({ block: "center", behavior: "smooth" }); }, 80);
        setTimeout(() => setHiId(null), 2600);
        break;
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focus?.nonce]);

  const isSearching = searchQuery.trim().length > 0;
  const q = searchQuery.trim().toLowerCase();
  const totalCount = GLOSSARY_CATS.reduce((s,c)=>s+(glossary[c]?.length||0),0);

  const searchResults = useMemo(()=>{
    if(!isSearching) return [];
    const hits=[];
    GLOSSARY_CATS.forEach(cat=>{
      (glossary[cat]||[]).forEach(t=>{
        if(t.term.toLowerCase().includes(q)||t.def.toLowerCase().includes(q)||(/^#?\d+$/.test(q)&&typeof t.num==="number"&&(t.num===parseInt(q.replace("#",""),10)||fmtNum(t.num).slice(1).startsWith(q.replace("#",""))))) hits.push({...t,category:cat});
      });
    });
    return hits;
  },[glossary,q,isSearching]);

  function saveEdit(cat,id){
    if(!editBuf.term.trim()) return;
    setGlossary(g=>({...g,[cat]:g[cat].map(t=>t.id===id?{...t,...editBuf}:t)}));
    setEditingId(null);
  }
  function saveAdd(){
    if(!newBuf.term.trim()) return;
    setGlossary(g=>({...g,[activeCategory]:[...g[activeCategory],{...newBuf,id:genId(),num:Math.max(0,...GLOSSARY_CATS.flatMap(c=>(g[c]||[]).map(x=>x.num||0)))+1}]}));
    setAddingNew(false); setNewBuf({term:"",def:""});
  }
  function doDelete(){
    if(!deleteConfirm) return;
    setGlossary(g=>({...g,[deleteConfirm.cat]:g[deleteConfirm.cat].filter(t=>t.id!==deleteConfirm.id)}));
    setDeleteConfirm(null);
  }

  const currentTerms = isSearching?[]:(glossary[activeCategory]||[]);

  function TermRow({t,cat}){
    const isEditing=editingId===t.id;
    const rowBase={display:"grid",gridTemplateColumns:"240px 1fr 64px",alignItems:"start",gap:16,padding:"16px 0",borderBottom:`1px solid ${NX.line}`};
    if(isEditing) return (
      <div style={{...rowBase,background:C.bg,padding:"9px 8px",borderRadius: 10,marginBottom:4}}>
        <input value={editBuf.term} onChange={e=>setEditBuf(b=>({...b,term:e.target.value}))} autoFocus
          style={{padding:"9px 12px",border:`1px solid ${NX.line}`,borderRadius: 12,fontSize:13,color:C.text,background:C.bgCard,outline:"none",width:"100%"}}/>
        <textarea value={editBuf.def} onChange={e=>setEditBuf(b=>({...b,def:e.target.value}))} rows={3}
          style={{padding:"9px 12px",border:`1px solid ${NX.line}`,borderRadius: 12,fontSize:13,color:C.text,background:C.bgCard,outline:"none",resize:"vertical",width:"100%",fontFamily:"inherit",lineHeight:1.6}}/>
        <div style={{display:"flex",flexDirection:"column",gap:5}}>
          <button onClick={()=>saveEdit(cat,t.id)} style={{padding:"7px 14px",background:NX.accent,color:"#fff",border:"none",borderRadius: 999,fontSize:13,fontWeight:600,cursor:"pointer"}}>Save</button>
          <button onClick={()=>setEditingId(null)} style={{padding:"7px 12px",background:"#fff",color:NX.sub,border:`1px solid ${NX.line}`,borderRadius: 999,fontSize:13,cursor:"pointer"}}>Cancel</button>
        </div>
      </div>
    );
    return (
      <div data-tid={t.id} style={{...rowBase,background:hiId===t.id?"#EEF3FF":"transparent",transition:"background .4s",borderRadius:hiId===t.id?10:0}}>
        <div style={{fontSize:14.5,fontWeight:600,color:NX.text,lineHeight:1.5,paddingTop:1,display:"flex",flexDirection:"column",gap:4}}>
          <span>{t.term}{typeof t.num==="number"&&<span style={{marginLeft:8,fontSize:11.5,fontWeight:600,color:"#9AA5BA"}}>{fmtNum(t.num)}</span>}</span>
          {t.isMetisOriginal && (
            <span style={{fontSize:11,fontWeight:600,color:NX.pm,background:"#E4EBFD",border:"none",borderRadius: 999,padding:"2px 10px",alignSelf:"flex-start",letterSpacing:"0.04em"}}>Metis Original</span>
          )}
        </div>
        <div style={{fontSize:14,color:NX.sub,lineHeight:1.7}}>{t.def}</div>
        <div style={{display:"flex",gap:6,justifyContent:"flex-end",paddingTop:2,flexWrap:"wrap"}}>
          {canJump&&getTermIndex()[String(t.term).toLowerCase()]&&<button onClick={()=>onOpenInGravity?.(t.term)} title="Show this term as a node in Gravity" style={{background:"none",border:"none",cursor:"pointer",color:NX.accent,fontSize:12.5,fontWeight:600,padding:3,whiteSpace:"nowrap"}}>Gravity ↗</button>}
          <button onClick={()=>{setEditingId(t.id);setEditBuf({term:t.term,def:t.def});setAddingNew(false);}}
            style={{background:"none",border:"none",cursor:"pointer",color:C.textWeak,fontSize:13,padding:3}}>✎</button>
          <button onClick={()=>setDeleteConfirm({cat,id:t.id})}
            style={{background:"none",border:"none",cursor:"pointer",color:C.textWeak,fontSize:13,padding:3}}>✕</button>
        </div>
      </div>
    );
  }

  return (
    <div style={{display:"flex",height:"100%",fontFamily: FONT,background:NX.card,border:`1px solid ${NX.line}`,borderRadius:24,overflow:"hidden"}}>
      {/* サイドバー */}
      <div style={{width:260,minWidth:260,background:"#F9FBFE",borderRight:`1px solid ${NX.line}`,display:"flex",flexDirection:"column",overflow:"hidden",flexShrink:0}}>
        <div style={{padding:"22px 22px 14px"}}>
          <div style={{fontSize:17,fontWeight:700,color:NX.text,fontFamily: FONT}}>Glossary</div>
          <div style={{fontSize:13,color:NX.weak,marginTop:3}}>{totalCount} terms</div>
        </div>
        <div style={{flex:1,overflowY:"auto",padding:"4px 12px 12px"}}>
          {GLOSSARY_CATS.map((cat,i)=>(
            <div key={cat} onClick={()=>{setActiveCategory(cat);setSearchQuery("");setAddingNew(false);setEditingId(null);}}
              style={{display:"flex",alignItems:"center",justifyContent:"space-between",padding:"10px 12px",cursor:"pointer",borderRadius:14,marginBottom:2,
                background:!isSearching&&activeCategory===cat?"#E4EBFD":"transparent"}}>
              <span style={{fontSize:13,fontWeight:!isSearching&&activeCategory===cat?600:400,
                color:!isSearching&&activeCategory===cat?GL_ACCENT:C.textMid,
                whiteSpace:"nowrap",overflow:"hidden",textOverflow:"ellipsis",maxWidth:170}}>
                {i+1}. {cat}
              </span>
              <span style={{fontSize:12,color:!isSearching&&activeCategory===cat?GL_ACCENT:C.textWeak,
                background:!isSearching&&activeCategory===cat?"#2257F022":"#EDF1F6",
                borderRadius: 999,padding:"2px 9px",fontWeight:500,flexShrink:0}}>
                {glossary[cat]?.length||0}
              </span>
            </div>
          ))}
        </div>
      </div>

      {/* メイン */}
      <div style={{flex:1,display:"flex",flexDirection:"column",overflow:"hidden"}}>
        {/* トップバー */}
        <div style={{padding:"16px 24px",background:NX.card,borderBottom:`1px solid ${NX.line}`,display:"flex",alignItems:"center",gap:10,flexShrink:0}}>
          <div style={{position:"relative",flex:1,maxWidth:380}}>
            <span style={{position:"absolute",left:14,top:"50%",transform:"translateY(-50%)",pointerEvents:"none",display:"flex"}}><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke={NX.weak} strokeWidth="2" strokeLinecap="round"><circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/></svg></span>
            <input value={searchQuery} onChange={e=>setSearchQuery(e.target.value)} placeholder="Search terms…"
              style={{width:"100%",padding:"10px 16px 10px 38px",border:`1px solid ${NX.line}`,borderRadius: 999,fontFamily:FONT,fontSize:14,color:NX.text,background:"#F5F8FC",outline:"none",boxSizing:"border-box"}}/>
          </div>
          {!isSearching && (
            <button onClick={()=>{setAddingNew(true);setEditingId(null);}}
              style={{display:"flex",alignItems:"center",gap:5,padding:"10px 20px",background:NX.accent,color:"#fff",border:"none",borderRadius: 999,fontFamily:FONT,fontSize:14,fontWeight:600,cursor:"pointer",whiteSpace:"nowrap"}}>
              + Add term
            </button>
          )}
        </div>

        {/* コンテンツ */}
        <div style={{flex:1,overflowY:"auto",padding:"22px 28px"}}>
          {isSearching ? (
            searchResults.length===0 ? (
              <div style={{textAlign:"center",padding:"40px 0",color:C.textWeak,fontSize:13}}>「{searchQuery}” matches no terms</div>
            ) : (
              <>
                <div style={{fontSize:13,color:C.textMid,marginBottom:12}}>
                  <span style={{fontWeight:600,color:C.text}}>{searchResults.length}</span> terms found
                </div>
                {GLOSSARY_CATS.map(cat=>{
                  const hits=searchResults.filter(t=>t.category===cat);
                  if(hits.length===0) return null;
                  return (
                    <div key={cat}>
                      <div style={{fontSize:12,color:GL_ACCENT,fontWeight:700,letterSpacing:"0.06em",textTransform:"uppercase",marginTop:16,marginBottom:6}}>
                        ● {cat}（{hits.length}）
                      </div>
                      {hits.map(t=><TermRow key={t.id} t={t} cat={cat}/>)}
                    </div>
                  );
                })}
              </>
            )
          ) : (
            <>
              <div style={{display:"flex",alignItems:"center",gap:8,marginBottom:14}}>
                <div style={{fontSize:20,fontWeight:700,color:NX.text}}>{activeCategory}</div>
                <div style={{fontSize:13,color:C.textWeak,marginLeft:"auto"}}>{currentTerms.length} terms</div>
              </div>
              {addingNew && (
                <div style={{display:"grid",gridTemplateColumns:"240px 1fr 64px",alignItems:"start",gap:12,padding:"14px",borderRadius: 18,background:"#F5F8FC",marginBottom:10,border:`1px solid ${NX.accent}40`}}>
                  <input value={newBuf.term} onChange={e=>setNewBuf(b=>({...b,term:e.target.value}))} autoFocus placeholder="Enter a term"
                    style={{padding:"9px 12px",border:`1px solid ${NX.line}`,borderRadius: 12,fontSize:13,color:C.text,background:C.bgCard,outline:"none",width:"100%"}}/>
                  <textarea value={newBuf.def} onChange={e=>setNewBuf(b=>({...b,def:e.target.value}))} rows={3} placeholder="Enter the meaning"
                    style={{padding:"9px 12px",border:`1px solid ${NX.line}`,borderRadius: 12,fontSize:13,color:C.text,background:C.bgCard,outline:"none",resize:"vertical",width:"100%",fontFamily:"inherit",lineHeight:1.6}}/>
                  <div style={{display:"flex",flexDirection:"column",gap:5}}>
                    <button onClick={saveAdd} style={{padding:"7px 14px",background:NX.accent,color:"#fff",border:"none",borderRadius: 999,fontSize:13,fontWeight:600,cursor:"pointer"}}>Add</button>
                    <button onClick={()=>setAddingNew(false)} style={{padding:"7px 12px",background:"#fff",color:NX.sub,border:`1px solid ${NX.line}`,borderRadius: 999,fontSize:13,cursor:"pointer"}}>Cancel</button>
                  </div>
                </div>
              )}
              <div style={{display:"grid",gridTemplateColumns:"240px 1fr 64px",gap:12,padding:"6px 0",borderBottom:`1px solid ${NX.line}`,marginBottom:2}}>
                <div style={{fontSize:11,fontWeight:600,color:NX.weak,letterSpacing:"0.06em",textTransform:"uppercase"}}>Term</div>
                <div style={{fontSize:11,fontWeight:600,color:NX.weak,letterSpacing:"0.06em",textTransform:"uppercase"}}>Meaning</div>
                <div/>
              </div>
              {currentTerms.length===0 ? (
                <div style={{textAlign:"center",padding:"40px 0",color:C.textWeak,fontSize:13}}>No terms yet</div>
              ) : currentTerms.map(t=><TermRow key={t.id} t={t} cat={activeCategory}/>)}
            </>
          )}
        </div>
      </div>

      {/* 削除確認 */}
      {deleteConfirm && (
        <div style={{position:"fixed",inset:0,background:"rgba(13,21,48,0.32)",display:"flex",alignItems:"center",justifyContent:"center",zIndex:200}}>
          <div style={{background:"#fff",borderRadius:24,padding:"26px 28px",width:380,boxShadow:"0 24px 64px rgba(15,47,196,0.18)"}}>
            <div style={{fontSize:14,fontWeight:700,color:C.text,marginBottom:8}}>Delete this term?</div>
            <div style={{fontSize:13,color:C.textMid,marginBottom:18,lineHeight:1.6}}>
              「{glossary[deleteConfirm.cat]?.find(t=>t.id===deleteConfirm.id)?.term}” will be deleted. This cannot be undone.
            </div>
            <div style={{display:"flex",justifyContent:"flex-end",gap:10}}>
              <button onClick={()=>setDeleteConfirm(null)} style={{padding:"9px 18px",background:"#fff",color:NX.sub,border:`1px solid ${NX.line}`,borderRadius: 999,fontFamily:FONT,fontSize:13,cursor:"pointer"}}>Cancel</button>
              <button onClick={doDelete} style={{padding:"9px 18px",background:"#B42318",color:"#fff",border:"none",borderRadius: 999,fontFamily:FONT,fontSize:13,fontWeight:600,cursor:"pointer"}}>Delete</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

// ── Gantt View ──
const TASK_STATUS = {
  done:    { color: C.human,    label: "Done",   bg: "#E4EBFD" },
  active:  { color: C.thing,    label: "In progress", bg: "#E4EBFD" },
  delay:   { color: C.critical, label: "Delayed",   bg: "#FDE7E4" },
  pending: { color: C.textWeak, label: "Not started", bg: C.bg },
};

function GanttView({ project, onTaskSelect, selectedTaskId }) {
  const tasks = project.tasks || [];
  if (!tasks.length) return null;

  // 全Taskの期間からガント幅を計算
  const allDates = tasks.flatMap(t => [new Date(t.start), new Date(t.end)]);
  const minDate = new Date(Math.min(...allDates));
  const maxDate = new Date(Math.max(...allDates));
  // 月単位のラベルを生成
  const months = [];
  const cur = new Date(minDate.getFullYear(), minDate.getMonth(), 1);
  const end = new Date(maxDate.getFullYear(), maxDate.getMonth() + 1, 1);
  while (cur < end) {
    months.push(new Date(cur));
    cur.setMonth(cur.getMonth() + 1);
  }
  const totalDays = (maxDate - minDate) / 86400000 + 1;
  const pct = (d) => Math.max(0, Math.min(100, (new Date(d) - minDate) / (totalDays * 86400000) * 100));
  const today = new Date();
  const todayPct = pct(today);

  return (
    <div style={{ background: NX.card, border: `1px solid ${NX.line}`, borderRadius: 24, overflow: "hidden" }}>
      {/* ヘッダー */}
      <div style={{ display: "flex", alignItems: "center", padding: "10px 16px", borderBottom: `1px solid ${C.border}`, background: C.bgCard }}>
        <div style={{ width: 7, height: 7, borderRadius: "50%", background: C.thing, marginRight: 8 }} />
        <span style={{ fontSize: 13, fontWeight: 700, color: C.textWeak, fontFamily: FONT, letterSpacing: "0.08em" }}>SCHEDULE VIEW</span>
        <span style={{ fontSize: 12, color: C.textWeak, marginLeft: 8 }}>Click a task to edit</span>
        <div style={{ flex: 1 }} />
        {/* 凡例 */}
        <div style={{ display: "flex", gap: 10 }}>
          {Object.entries(TASK_STATUS).map(([k, v]) => (
            <div key={k} style={{ display: "flex", alignItems: "center", gap: 4, fontSize: 11, color: C.textWeak }}>
              <div style={{ width: 8, height: 8, borderRadius: 10, background: v.color }} />
              {v.label}
            </div>
          ))}
        </div>
      </div>

      {/* ガント本体 */}
      <div style={{ padding: "0 0 12px" }}>
        {/* 月ヘッダー */}
        <div style={{ display: "grid", gridTemplateColumns: "140px 1fr", borderBottom: `1px solid ${C.border}` }}>
          <div style={{ padding: "6px 12px", fontSize: 11, color: C.textWeak, borderRight: `1px solid ${C.border}` }}>Task</div>
          <div style={{ position: "relative", height: 24 }}>
            {months.map((m, i) => {
              const leftPct = pct(m);
              return (
                <div key={i} style={{ position: "absolute", left: `${leftPct}%`, top: 0, height: "100%", borderLeft: `1px solid ${C.border}`, paddingLeft: 4, display: "flex", alignItems: "center" }}>
                  <span style={{ fontSize: 10, color: C.textWeak, fontFamily: FONT, whiteSpace: "nowrap" }}>
                    {m.getFullYear()}/{String(m.getMonth() + 1).padStart(2, "0")}
                  </span>
                </div>
              );
            })}
          </div>
        </div>

        {/* Task行 */}
        {tasks.map((task, i) => {
          const st = TASK_STATUS[task.status] || TASK_STATUS.pending;
          const barLeft = pct(task.start);
          const barWidth = Math.max(0.5, pct(task.end) - barLeft);
          const isSelected = selectedTaskId === task.id;
          return (
            <div key={task.id} onClick={() => onTaskSelect(task)}
              style={{ display: "grid", gridTemplateColumns: "140px 1fr", borderBottom: `1px solid ${C.border}`, cursor: "pointer", background: isSelected ? C.bg : "transparent", transition: "background 0.1s" }}
              onMouseEnter={e => { if (!isSelected) e.currentTarget.style.background = C.bg; }}
              onMouseLeave={e => { if (!isSelected) e.currentTarget.style.background = "transparent"; }}>
              {/* Task名 */}
              <div style={{ padding: "6px 12px", borderRight: `1px solid ${C.border}`, display: "flex", alignItems: "center", gap: 6 }}>
                <div style={{ width: 5, height: 5, borderRadius: 1, background: st.color, flexShrink: 0 }} />
                <span style={{ fontSize: 12, color: isSelected ? C.text : C.textMid, fontWeight: isSelected ? 600 : 400, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{task.name}</span>
              </div>
              {/* バー */}
              <div style={{ position: "relative", height: 32, display: "flex", alignItems: "center" }}>
                {/* today線 */}
                {todayPct > 0 && todayPct < 100 && (
                  <div style={{ position: "absolute", left: `${todayPct}%`, top: 0, bottom: 0, width: 1, background: C.critical, opacity: 0.4, zIndex: 1 }} />
                )}
                {/* バー背景（予定） */}
                <div style={{ position: "absolute", left: `${barLeft}%`, width: `${barWidth}%`, height: 14, background: st.color + "22", borderRadius: 10, border: `1px solid ${st.color}44` }} />
                {/* バー前景（Actual） */}
                <div style={{ position: "absolute", left: `${barLeft}%`, width: `${barWidth * task.progress / 100}%`, height: 14, background: st.color, borderRadius: 10, opacity: 0.85 }} />
                {/* 進捗% */}
                {task.progress > 0 && (
                  <div style={{ position: "absolute", left: `${barLeft + barWidth / 2}%`, transform: "translateX(-50%)", fontSize: 10, color: task.progress > 50 ? "#fff" : st.color, fontFamily: FONT, fontWeight: 700, zIndex: 2, pointerEvents: "none" }}>
                    {task.progress}%
                  </div>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

// ── Gravity View（SVG直接描画）──
function GravityView({ project, onUpdateGravity, focus, onOpenGlossary }) {
  const [activeTab, setActiveTab] = useState("gravity");
  const [selectedNode, setSelectedNode] = useState(null);
  const [simCoupling, setSimCoupling] = useState(null); // ドラッグシミュレーション中の仮結合度 { nodeId: value }
  const [addPopup, setAddPopup] = useState(null); // null | "node" | "edge"
  const [newNodeForm, setNewNodeForm] = useState({ id: "", category: "Concept" });
  const [newEdgeForm, setNewEdgeForm] = useState({ source: "", target: "", edge_type: "Dependency" });
  const [graphQuery, setGraphQuery] = useState("");
  // jump-in from the Glossary: select the node that belongs to that term
  useEffect(() => {
    if (!focus || !project?.isSample) return;
    const k = String(focus.term || "").toLowerCase();
    const hit = getSampleGravityNodes().find(n => String(n.label || n.id).toLowerCase() === k);
    if (hit) { setSelectedNode(hit); setActiveTab("gravity"); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focus?.nonce]);
  const canvasRef = useRef(null);
  const chartRef  = useRef(null);
  const { nodes, edges: projectEdges, drift } = project?.gravity || { nodes: [], edges: [], drift: { labels:[], plan:[], actual:[] } };
  // Sample PRJ: 固定84Nodesの参考オントロジー(ONT_GRAVITY_NODES)を使う。
  // 新規作成・実Project: project.gravity.nodesをそのまま使う(TBD義=空。新規作成直後は空状態を表示する、以前からの仕様)。
  const gravNodes = project?.isSample ? getSampleGravityNodes() : (nodes || []);
  const edges = project?.isSample ? ONT_GRAVITY_EDGES : (projectEdges || []);

  // Drift chartをCanvas2Dで描画
  // NOTE: このHookは必ず早期returnより前に置くこと。
  // gravNodesの有無でHooks呼び出し数が変わると、Project切り替え時に
  // 同一コンポーネントインスタンス内でHooks数不一致となりReactがクラッシュする(白画面化)。
  useEffect(() => {
    if (activeTab !== "drift" || !canvasRef.current) return;
    if (chartRef.current) { chartRef.current.destroy(); chartRef.current = null; }
    const { labels, plan, actual } = drift || { labels: [], plan: [], actual: [] };

    // Dynamic import of Chart.js via window.Chart (loaded globally)
    const draw = () => {
      if (!window.Chart) { setTimeout(draw, 100); return; }
      chartRef.current = new window.Chart(canvasRef.current, {
        type: "line",
        data: {
          labels,
          datasets: [
            { label: "Forecast", data: plan,   borderColor: "#1B43D6", borderWidth: 2, borderDash: [5,3], pointRadius: 0, fill: false, tension: 0.3 },
            { label: "Actual", data: actual, borderColor: "#2257F0", borderWidth: 2, pointRadius: 3,    pointBackgroundColor: "#2257F0", fill: "-1", backgroundColor: "rgba(175,169,236,0.22)", tension: 0.3 },
          ]
        },
        options: {
          responsive: true, maintainAspectRatio: false,
          plugins: { legend: { display: false } },
          scales: {
            x: { grid: { display: false }, ticks: { font: { size: 10 } } },
            y: { min: 0, max: 110, ticks: { font: { size: 10 }, callback: v => v + "%" }, grid: { color: "rgba(0,0,0,0.05)" } }
          }
        }
      });
    };
    draw();
    return () => { if (chartRef.current) { chartRef.current.destroy(); chartRef.current = null; } };
  }, [activeTab, project]);

  // No data yetの場合は空状態を表示(コアNodes「Project Management」1のみの場合もNot entered扱い)
  if (!gravNodes || gravNodes.length <= 1) {
    return (
      <div style={{ background: NX.card, border: `1px solid ${NX.line}`, borderRadius: 24 }}>
        <div style={{ display: "flex", alignItems: "center", padding: "14px 20px", borderBottom: `1px solid ${NX.line}`, background: NX.card, borderRadius: "24px 24px 0 0" }}>
          <div style={{ width: 7, height: 7, borderRadius: "50%", background: C.human, marginRight: 8 }} />
          <span style={{ fontSize: 13, fontWeight: 700, color: C.textWeak, fontFamily: FONT, letterSpacing: "0.08em" }}>GRAVITY VIEW</span>
        </div>
        <div style={{ display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", padding: "60px 20px", gap: 12 }}>
          <div style={{ width: 48, height: 48, borderRadius: "50%", border: `2px solid ${C.border}`, display: "flex", alignItems: "center", justifyContent: "center" }}>
            <span style={{ fontSize: 20, color: C.textWeak }}>⬡</span>
          </div>
          <div style={{ fontSize: 13, fontWeight: 500, color: C.textMid }}>No data yet</div>
          <div style={{ fontSize: 13, color: C.textWeak, textAlign: "center", lineHeight: 1.6 }}>Once a WBS, schedule or meeting notes are added,<br />the Gravity graph will be generated</div>
        </div>
      </div>
    );
  }

  const maxC = Math.max(...gravNodes.map(n => n.coupling));

  const nodeColor = (n) => {
    const r = n.coupling / maxC;
    if (r > 0.80) return { fill: "#1B43D6", stroke: "#1B43D6", text: "#FFFFFF" };
    if (r > 0.60) return { fill: "#2257F0", stroke: "#2257F0", text: "#FFFFFF" };
    if (n.type === "S") return { fill: "#8FA8F0", stroke: "#8FA8F0", text: "#0D1530" };
    return { fill: "#DCE6FD", stroke: "#8FA8F0", text: "#0D1530" };
  };

  const edgeStyle = (w) => {
    if (w >= 4)   return { stroke: "#1B43D6", width: w * 1.1, opacity: 0.72 };
    if (w >= 3)   return { stroke: "#4F78F2", width: w * 0.7, opacity: 0.62 };
    if (w >= 2)   return { stroke: "#8FA8F0", width: w * 0.5, opacity: 0.55 };
    return              { stroke: "#DCE6FD", width: 1.0,     opacity: 0.45 };
  };

  const statNodes = gravNodes.filter(n => !n.glossary);
  const avgCoupling = (statNodes.reduce((a, n) => a + n.coupling, 0) / Math.max(1, statNodes.length)).toFixed(1);
  const highGravity = statNodes.filter(n => n.coupling / maxC > 0.7).length;

  // ユーザーが手動でAdd nodeする。数値パラメータは低めの初期値を与え、
  // 実際の重要度は既存のシミュレーション/ドラッグ操作で後から調整してもらう前提。
  const handleAddNode = () => {
    const id = newNodeForm.id.trim();
    if (!id || gravNodes.some(n => n.id === id)) return;
    const newNode = { id, category: newNodeForm.category, orbit: 2, coupling: 1.0, depStr: 1.0, changeProb: 20, commFreq: 20 };
    onUpdateGravity?.({ ...project.gravity, nodes: [...(project.gravity?.nodes || []), newNode] });
    setNewNodeForm({ id: "", category: "Concept" });
    setAddPopup(null);
  };

  // ユーザーが手動でAdd edgeする。
  const handleAddEdge = () => {
    const { source, target, edge_type } = newEdgeForm;
    if (!source || !target || source === target) return;
    const newEdge = { source, target, edge_type, direction: "→", strength: 0.6, frequency: "per-phase", label: "", note: "Manual" };
    onUpdateGravity?.({ ...project.gravity, edges: [...(project.gravity?.edges || []), newEdge] });
    setNewEdgeForm({ source: "", target: "", edge_type: "Dependency" });
    setAddPopup(null);
  };

  // NodesをDelete。紐づくエッジ(source/targetいずれかに含む)も連動してDelete。
  const handleDeleteNode = (nodeId) => {
    const nextNodes = (project.gravity?.nodes || []).filter(n => n.id !== nodeId);
    const nextEdges = (project.gravity?.edges || []).filter(e => e.source !== nodeId && e.target !== nodeId);
    onUpdateGravity?.({ ...project.gravity, nodes: nextNodes, edges: nextEdges });
    setSelectedNode(null);
  };

  const catCountsGV = Object.fromEntries(Object.keys(CAT_NEW).map(c => [c, gravNodes.filter(n => n.category === c).length]));
  const segBtn = (on) => ({ padding: "7px 18px", borderRadius: 999, border: `1px solid ${on ? "color-mix(in srgb, " + NX.accent + " 35%, #fff)" : "transparent"}`, background: on ? "color-mix(in srgb, " + NX.accent + " 12%, #fff)" : "transparent", color: on ? NX.accent : "#3F4A66", fontSize: 14, fontWeight: on ? 600 : 500, cursor: "pointer", fontFamily: "inherit" });
  const cardBox = { background: NX.card, border: `1px solid ${NX.line}`, borderRadius: 24 };
  const labelCap = { fontSize: 13, color: NX.weak, fontWeight: 600, letterSpacing: "0.08em", textTransform: "uppercase" };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>

      {/* Page head */}
      <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 12 }}>
        <div style={{ minWidth: 0 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
            <h1 style={{ margin: 0, fontSize: 26, fontWeight: 700, letterSpacing: "-0.01em", color: NX.text }}>Gravity View</h1>
            <span style={{ padding: "3px 10px", borderRadius: 999, background: "color-mix(in srgb, " + NX.accent + " 10%, #fff)", color: NX.accent, fontSize: 12.5, fontWeight: 600 }}>
              {project?.isSample ? `Sample · 84-node ontology + ${gravNodes.filter(n => n.glossary).length} glossary terms` : `${gravNodes.length} nodes`}
            </span>
          </div>
          <div style={{ fontSize: 14, color: NX.sub, marginTop: 2 }}>Drag nodes to try layouts. Click a node to inspect its relations.</div>
        </div>
        <div style={{ flex: 1 }} />
        {activeTab === "gravity" && (
          <input value={graphQuery} onChange={e => setGraphQuery(e.target.value)} placeholder="Search nodes"
            style={{ width: 220, padding: "9px 14px", borderRadius: 999, border: `1px solid ${NX.line}`, background: "#fff", fontSize: 14, color: NX.text, outline: "none", fontFamily: "inherit" }} />
        )}
        <div style={{ display: "flex", gap: 4 }}>
          {[["gravity", "Graph"], ["drift", "Drift"]].map(([tab, label]) => (
            <button key={tab} onClick={() => { setActiveTab(tab); setSelectedNode(null); }} style={segBtn(activeTab === tab)}>{label}</button>
          ))}
        </div>
        {!project?.isSample && (
          <button onClick={() => setAddPopup("menu")} title="Add a node or an edge"
            style={{ display: "flex", alignItems: "center", gap: 8, padding: "8px 16px", background: NX.accent, color: "#fff", border: "none", borderRadius: 999, fontSize: 14, fontWeight: 600, cursor: "pointer", fontFamily: "inherit" }}>
            <span style={{ fontSize: 18, lineHeight: 1 }}>+</span> Add
          </button>
        )}
      </div>

      {activeTab === "gravity" && (
        <div style={{ display: "flex", flexWrap: "wrap", gap: 14, alignItems: "stretch" }}>

          {/* Canvas */}
          <div style={{ flex: "1 1 560px", minWidth: 0, boxSizing: "border-box", background: NX.canvas, border: `1px solid ${NX.canvasLine}`, borderRadius: 24, padding: "16px 18px 14px", display: "flex", flexDirection: "column", justifyContent: "center", gap: 10 }}>
            <ProjectGravityGraph key={project?.id} nodes={gravNodes} edges={edges} selectedNode={selectedNode} onSelectNode={setSelectedNode} onSimulate={setSimCoupling} draggable={true} size="page" query={graphQuery} />
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
              <span style={{ padding: "6px 14px", borderRadius: 12, background: "#fff", border: `1px solid ${NX.line}`, fontSize: 13, color: "#2A3350" }}>{gravNodes.length} nodes · {edges.length} relations</span>
            </div>
          </div>

          {/* Inspector */}
          <div style={{ ...cardBox, flex: "0 0 340px", minWidth: 0, boxSizing: "border-box", padding: "20px 22px", display: "flex", flexDirection: "column", gap: 16 }}>
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
              {[
                { label: "Avg coupling", value: avgCoupling, bg: "#E5EFFD", fg: "#1B4796" },
                { label: "High-gravity nodes", value: String(highGravity), bg: highGravity ? "#FDE7E4" : "#E1F4EC", fg: highGravity ? "#9C1F14" : "#0B6B53" },
              ].map((m, i) => (
                <div key={i} style={{ background: m.bg, borderRadius: 16, padding: "10px 14px" }}>
                  <div style={{ fontSize: 13, color: "#3F4A66" }}>{m.label}</div>
                  <div style={{ fontSize: 24, fontWeight: 700, color: m.fg, lineHeight: 1.2 }}>{m.value}</div>
                </div>
              ))}
            </div>

            <div>
              <div style={{ ...labelCap, marginBottom: 8, display: "flex", alignItems: "center", gap: 8 }}>
                Gravity ranking
                {simCoupling && <span style={{ fontSize: 13, fontWeight: 600, color: "#8A5300", background: "#FFF1D6", border: "1px solid #F5DDA6", borderRadius: 999, padding: "1px 8px", textTransform: "none", letterSpacing: 0 }}>Estimated</span>}
              </div>
              <div style={{ display: "flex", flexDirection: "column", gap: 2, maxHeight: 250, overflowY: "auto" }}>
                {[...gravNodes].filter(n => !n.glossary).sort((a, b) => (simCoupling ? (simCoupling[b.id] ?? 0) - (simCoupling[a.id] ?? 0) : b.coupling - a.coupling)).slice(0, 30).map((n, i) => {
                  const cVal = simCoupling ? (simCoupling[n.id] ?? n.coupling) : n.coupling;
                  const pct = Math.round((cVal / (simCoupling ? 5 : maxC)) * 100);
                  const isSelected = selectedNode?.id === n.id;
                  return (
                    <div key={i} onClick={() => setSelectedNode(isSelected ? null : n)}
                      style={{ display: "flex", alignItems: "center", gap: 10, cursor: "pointer", padding: "6px 8px", borderRadius: 10, background: isSelected ? "color-mix(in srgb, " + NX.accent + " 9%, #fff)" : "transparent" }}>
                      <i style={{ width: 10, height: 10, borderRadius: "50%", background: n.orbit === 0 ? NX.pm : (CAT_NEW[n.category] || NX.ring), flexShrink: 0 }} />
                      <span style={{ fontSize: 13, color: "#2A3350", width: 96, flexShrink: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{n.label || n.id}</span>
                      <div style={{ flex: 1, height: 5, background: "#E7ECF4", borderRadius: 99, overflow: "hidden" }}>
                        <div style={{ height: "100%", width: `${pct}%`, background: simCoupling ? "#E39A1F" : NX.accent, borderRadius: 99, opacity: 0.85 }} />
                      </div>
                      <span style={{ fontSize: 13, color: NX.sub, width: 24, textAlign: "right", fontWeight: 600 }}>{cVal.toFixed(1)}</span>
                    </div>
                  );
                })}
              </div>
            </div>

            <div style={{ borderTop: `1px solid #E7ECF4`, paddingTop: 14 }}>
              <div style={{ ...labelCap, marginBottom: 8 }}>Node detail</div>
              {selectedNode ? (
                <div style={{ background: "#F5F8FC", borderRadius: 16, padding: "12px 14px" }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 4, gap: 8 }}>
                    <span style={{ fontSize: 15, fontWeight: 700, color: NX.text }}>{selectedNode.label || selectedNode.id}{typeof selectedNode.num === "number" && <span style={{ marginLeft: 8, fontSize: 11.5, fontWeight: 600, color: "#9AA5BA" }}>{fmtNum(selectedNode.num)}</span>}</span>
                    <span style={{ fontSize: 15, fontWeight: 700, color: NX.accent }}>{(selectedNode.coupling || 0).toFixed(1)}</span>
                  </div>
                  <div style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12.5, color: NX.sub, marginBottom: 10 }}>
                    <i style={{ width: 9, height: 9, borderRadius: "50%", background: selectedNode.orbit === 0 ? NX.pm : (CAT_NEW[selectedNode.category] || NX.ring) }} />
                    {selectedNode.category} · {edges.filter(e => e.source === selectedNode.id || e.target === selectedNode.id).length} relations
                  </div>
                  <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                    {[
                      { label: "Dependency strength", value: selectedNode.depStr, max: 5 },
                      { label: "Change probability",  value: selectedNode.changeProb, max: 100, suffix: "%" },
                      { label: "Communication freq.", value: selectedNode.commFreq, max: 100 },
                    ].filter(m => typeof m.value === "number").map((m, i) => {
                      const pct = Math.round((typeof m.suffix === "undefined" ? m.value / m.max * 100 : m.value));
                      const c = pct > 70 ? C.critical : pct > 45 ? C.warning : C.thing;
                      return (
                        <div key={i}>
                          <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 3 }}>
                            <span style={{ fontSize: 13, color: NX.weak }}>{m.label}</span>
                            <span style={{ fontSize: 13, fontWeight: 700, color: c }}>{m.value}{m.suffix || ""}</span>
                          </div>
                          <Bar value={m.suffix ? m.value : m.value / m.max * 100} color={c} height={4} />
                        </div>
                      );
                    })}
                  </div>
                  {project?.isSample && (() => {
                    const g = getTermIndex()[String(selectedNode.label || selectedNode.id).toLowerCase()];
                    if (!g) return null;
                    return (
                      <div style={{ marginTop: 12, paddingTop: 10, borderTop: `1px solid ${NX.line}` }}>
                        <div style={{ fontSize: 11, fontWeight: 600, color: NX.weak, letterSpacing: "0.06em", textTransform: "uppercase", marginBottom: 4 }}>Glossary · {g.cat}</div>
                        <div style={{ fontSize: 12.5, color: NX.sub, lineHeight: 1.6, display: "-webkit-box", WebkitLineClamp: 5, WebkitBoxOrient: "vertical", overflow: "hidden" }}>{g.def}</div>
                        <button onClick={() => onOpenGlossary?.(g.term)} style={{ marginTop: 8, padding: "6px 14px", borderRadius: 999, border: `1px solid ${NX.line}`, background: "#fff", color: NX.accent, fontSize: 12.5, fontWeight: 600, cursor: "pointer", fontFamily: "inherit" }}>Open in Glossary →</button>
                      </div>
                    );
                  })()}
                  {!project?.isSample && selectedNode.orbit !== 0 && (
                    <button onClick={() => handleDeleteNode(selectedNode.id)}
                      style={{ marginTop: 12, width: "100%", padding: "8px 0", fontSize: 13, fontWeight: 600, color: C.critical, background: "#fff", border: `1px solid ${C.critical}55`, borderRadius: 999, cursor: "pointer", fontFamily: "inherit" }}>
                      Delete this node
                    </button>
                  )}
                </div>
              ) : (
                <div style={{ fontSize: 13, color: NX.weak, lineHeight: 1.6 }}>Select a node on the canvas or in the ranking to see its details.</div>
              )}
            </div>
          </div>
        </div>
      )}

      {activeTab === "drift" && (
        <div style={{ background: NX.card, border: `1px solid ${NX.line}`, borderRadius: 24, padding: "20px 24px" }}>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(4,1fr)", gap: 8, marginBottom: 14 }}>
            {[
              { label: "schedule drift", value: "−18 days", color: C.critical },
              { label: "risk accumulation", value: "+4 items", color: C.critical },
              { label: "velocity trend", value: "↓12%", color: C.human },
              { label: "on-track prob.", value: "34%", color: C.human },
            ].map((m, i) => (
              <div key={i} style={{ background: C.bg, borderRadius: 10, padding: "8px 10px" }}>
                <div style={{ fontSize: 11, color: C.textWeak, marginBottom: 2 }}>{m.label}</div>
                <div style={{ fontSize: 16, fontWeight: 700, color: m.color, fontFamily: FONT }}>{m.value}</div>
              </div>
            ))}
          </div>

          <div style={{ fontSize: 12, color: C.textWeak, fontFamily: FONT, marginBottom: 8, letterSpacing: "0.06em" }}>
            Forecast vs actual drift
          </div>
          <div style={{ position: "relative", width: "100%", height: 180 }}>
            <canvas ref={canvasRef} role="img" aria-label="Area chart showing the gap between forecast and actual" />
          </div>
          <div style={{ display: "flex", gap: 16, marginTop: 8 }}>
            {[
              { color: "#1B43D6", label: "Forecast", dash: true },
              { color: "#2257F0", label: "Actual", dash: false },
            ].map((l, i) => (
              <div key={i} style={{ display: "flex", alignItems: "center", gap: 5, fontSize: 12, color: C.textWeak }}>
                <svg width={20} height={4}>
                  <line x1={0} y1={2} x2={20} y2={2} stroke={l.color} strokeWidth={2} strokeDasharray={l.dash ? "4 2" : "none"} strokeLinecap="round" />
                </svg>
                {l.label}
              </div>
            ))}
            <div style={{ display: "flex", alignItems: "center", gap: 5, fontSize: 12, color: C.textWeak }}>
              <div style={{ width: 12, height: 8, background: "#8FA8F0", opacity: 0.35, borderRadius: 10 }} />
              drift zone
            </div>
          </div>
        </div>
      )}

      {/* Footer */}
      <div style={{ fontSize: 13, color: NX.weak, padding: "0 4px" }}>Generated from Semantic Space  —  MDM Engine  ·　Dependency Strength　·　Change Probability　·　Communication Frequency　·　Coupling Score</div>
      {addPopup && (
        <>
          <div onClick={() => setAddPopup(null)} style={{ position: "fixed", inset: 0, background: "rgba(26,24,51,0.22)", zIndex: 200, backdropFilter: "blur(2px)" }} />
          <div style={{ position: "fixed", top: "50%", left: "50%", transform: "translate(-50%, -50%)", width: 340, background: C.bgCard, border: `1.5px solid ${C.border}`, borderRadius: 14, boxShadow: "0 24px 64px rgba(0,0,0,0.14)", zIndex: 201, padding: 18 }}>

            {addPopup === "menu" && (
              <>
                <div style={{ fontSize: 12.5, fontWeight: 700, color: C.text, marginBottom: 14 }}>Add to Semantic Space</div>
                <button onClick={() => setAddPopup("node")}
                  style={{ width: "100%", textAlign: "left", padding: "10px 12px", marginBottom: 8, border: `1px solid ${C.border}`, borderRadius: 10, background: C.bg, cursor: "pointer" }}>
                  <div style={{ fontSize: 13, fontWeight: 700, color: C.text }}>+ Add node</div>
                  <div style={{ fontSize: 12, color: C.textWeak, marginTop: 2 }}>Add one new concept, person, deliverable, etc.</div>
                </button>
                <button onClick={() => setAddPopup("edge")}
                  style={{ width: "100%", textAlign: "left", padding: "10px 12px", border: `1px solid ${C.border}`, borderRadius: 10, background: C.bg, cursor: "pointer" }}>
                  <div style={{ fontSize: 13, fontWeight: 700, color: C.text }}>+ Add edge</div>
                  <div style={{ fontSize: 12, color: C.textWeak, marginTop: 2 }}>Add one relation between existing nodes</div>
                </button>
              </>
            )}

            {addPopup === "node" && (
              <>
                <div style={{ fontSize: 12.5, fontWeight: 700, color: C.text, marginBottom: 14 }}>Add node</div>
                <label style={{ fontSize: 12, color: C.textWeak, display: "block", marginBottom: 4 }}>Node name</label>
                <input value={newNodeForm.id} onChange={e => setNewNodeForm(f => ({ ...f, id: e.target.value }))}
                  placeholder="e.g. Recovery plan" autoFocus
                  style={{ width: "100%", padding: "7px 10px", fontSize: 13, border: `1px solid ${C.border}`, borderRadius: 10, marginBottom: 12, fontFamily: FONT }} />
                <label style={{ fontSize: 12, color: C.textWeak, display: "block", marginBottom: 4 }}>Category</label>
                <select value={newNodeForm.category} onChange={e => setNewNodeForm(f => ({ ...f, category: e.target.value }))}
                  style={{ width: "100%", padding: "7px 10px", fontSize: 13, border: `1px solid ${C.border}`, borderRadius: 10, marginBottom: 16, fontFamily: FONT }}>
                  {["Concept", "Organization", "Process", "Issue", "Artifact"].map(c => <option key={c} value={c}>{c}</option>)}
                </select>
                <div style={{ display: "flex", gap: 8 }}>
                  <button onClick={() => setAddPopup("menu")} style={{ flex: 1, padding: "8px 0", fontSize: 13, border: `1px solid ${C.border}`, borderRadius: 10, background: "transparent", color: C.textMid, cursor: "pointer" }}>Back</button>
                  <button onClick={handleAddNode} disabled={!newNodeForm.id.trim()}
                    style={{ flex: 1, padding: "8px 0", fontSize: 13, fontWeight: 700, border: "none", borderRadius: 10, background: newNodeForm.id.trim() ? C.human : C.border, color: "#fff", cursor: newNodeForm.id.trim() ? "pointer" : "default" }}>Add</button>
                </div>
              </>
            )}

            {addPopup === "edge" && (
              <>
                <div style={{ fontSize: 12.5, fontWeight: 700, color: C.text, marginBottom: 14 }}>Add edge</div>
                <label style={{ fontSize: 12, color: C.textWeak, display: "block", marginBottom: 4 }}>From</label>
                <select value={newEdgeForm.source} onChange={e => setNewEdgeForm(f => ({ ...f, source: e.target.value }))}
                  style={{ width: "100%", padding: "7px 10px", fontSize: 13, border: `1px solid ${C.border}`, borderRadius: 10, marginBottom: 10 }}>
                  <option value="">Select</option>
                  {gravNodes.map(n => <option key={n.id} value={n.id}>{n.id}</option>)}
                </select>
                <label style={{ fontSize: 12, color: C.textWeak, display: "block", marginBottom: 4 }}>To</label>
                <select value={newEdgeForm.target} onChange={e => setNewEdgeForm(f => ({ ...f, target: e.target.value }))}
                  style={{ width: "100%", padding: "7px 10px", fontSize: 13, border: `1px solid ${C.border}`, borderRadius: 10, marginBottom: 10 }}>
                  <option value="">Select</option>
                  {gravNodes.map(n => <option key={n.id} value={n.id}>{n.id}</option>)}
                </select>
                <label style={{ fontSize: 12, color: C.textWeak, display: "block", marginBottom: 4 }}>Relation type</label>
                <select value={newEdgeForm.edge_type} onChange={e => setNewEdgeForm(f => ({ ...f, edge_type: e.target.value }))}
                  style={{ width: "100%", padding: "7px 10px", fontSize: 13, border: `1px solid ${C.border}`, borderRadius: 10, marginBottom: 16 }}>
                  {["Structural", "Dependency", "Temporal", "Governance", "Knowledge"].map(t => <option key={t} value={t}>{t}</option>)}
                </select>
                <div style={{ display: "flex", gap: 8 }}>
                  <button onClick={() => setAddPopup("menu")} style={{ flex: 1, padding: "8px 0", fontSize: 13, border: `1px solid ${C.border}`, borderRadius: 10, background: "transparent", color: C.textMid, cursor: "pointer" }}>Back</button>
                  <button onClick={handleAddEdge} disabled={!newEdgeForm.source || !newEdgeForm.target || newEdgeForm.source === newEdgeForm.target}
                    style={{ flex: 1, padding: "8px 0", fontSize: 13, fontWeight: 700, border: "none", borderRadius: 10, background: (newEdgeForm.source && newEdgeForm.target && newEdgeForm.source !== newEdgeForm.target) ? C.human : C.border, color: "#fff", cursor: "pointer" }}>Add</button>
                </div>
              </>
            )}

          </div>
        </>
      )}
    </div>
  );
}

function ProjectListRow({ project, selected, onClick, onArchive, onRestore }) {
  const st = STATUS[project.status];
  const scoreBadge = { critical: { bg: "#FDE7E4", color: C.critical }, warn: { bg: "#FFF1D6", color: "#8A5300" }, healthy: { bg: "#E1F4EC", color: "#0B6B53" } }[project.status] || { bg: C.bg, color: C.textMid };
  const critCount = project.alerts.filter(a => a.level === "critical").length;
  return (
    <div onClick={() => onClick(project)} style={{ position: "relative", padding: "14px 18px", background: selected ? "#EEF3FF" : "#fff", borderLeft: `3px solid ${selected ? NX.accent : "transparent"}`, borderBottom: `1px solid ${NX.line}`, cursor: "pointer", transition: "background 0.1s" }}
      onMouseEnter={e => { if (!selected) e.currentTarget.style.background = "#F5F8FC"; }}
      onMouseLeave={e => { if (!selected) e.currentTarget.style.background = "#fff"; }}
    >
      {project.isSample && (
        <span style={{ position: "absolute", top: 12, right: 14, fontSize: 10, fontWeight: 600, color: NX.weak, letterSpacing: "0.06em", fontFamily: FONT }}>
          SAMPLE
        </span>
      )}
      {!project.isSample && onArchive && (
        <button onClick={e => { e.stopPropagation(); onArchive(project); }} title="Archive"
          style={{ position: "absolute", top: 10, right: 12, fontSize: 12, color: C.textWeak, background: "none", border: "none", cursor: "pointer", padding: 3, opacity: 0.5, lineHeight: 1 }}
          onMouseEnter={e => e.currentTarget.style.opacity = 1}
          onMouseLeave={e => e.currentTarget.style.opacity = 0.5}>
          🗄
        </button>
      )}
      {onRestore && (
        <button onClick={e => { e.stopPropagation(); onRestore(project); }}
          style={{ position: "absolute", top: 6, right: 8, fontSize: 11, fontWeight: 600, color: NX.pm, background: "#E4EBFD", border: "1px solid #CADCF7", borderRadius: 999, padding: "3px 10px", cursor: "pointer" }}>
          Restore
        </button>
      )}
      <div style={{ fontSize: 11, color: NX.weak, fontFamily: FONT, marginBottom: 2 }}>{project.code}</div>
      <div style={{ fontSize: 14, fontWeight: 600, color: NX.text, marginBottom: 8 }}>{project.name}</div>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 4 }}>
        <span style={{ fontSize: 12, color: NX.sub }}>PM　{project.stakeholderNames?.n2?.name || project.owner?.split(" ")[0] || ""}</span>
        <span style={{ fontSize: 12, fontWeight: 600, padding: "2px 10px", borderRadius: 999, background: scoreBadge.bg, color: scoreBadge.color, fontFamily: FONT }}>{to10(project.score)} / 10</span>
      </div>
      <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 6 }}>
        <span style={{ fontSize: 11, color: NX.weak }}>Due {project.due}</span>
        <span style={{ fontSize: 11, color: NX.sub }}>{project.daysLeft}d left</span>
      </div>
      <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>
        {[{ l: "S", v: project.staticScore, c: AXIS.S.color }, { l: "D", v: project.dynamicScore, c: AXIS.D.color }].map(ax => (
          <div key={ax.l} style={{ display: "flex", gap: 5, alignItems: "center" }}>
            <span style={{ fontSize: 10, fontWeight: 600, color: NX.weak, fontFamily: FONT, width: 12 }}>{ax.l}</span>
            <Bar value={ax.v} color={ax.c} height={5} />
            <span style={{ fontSize: 11, color: NX.sub, fontFamily: FONT, width: 22, textAlign: "right" }}>{to10(ax.v)}</span>
          </div>
        ))}
      </div>
      {critCount > 0 && (
        <div style={{ marginTop: 6 }}>
          <span style={{ fontSize: 11, fontWeight: 600, padding: "2px 9px", borderRadius: 999, background: "#FDE7E4", color: "#B42318" }}>Critical {critCount}</span>
        </div>
      )}
    </div>
  );
}

// ── Project作成モーダル ──
const STATIC_FIELDS = [
  { key: "name",       label: "Project name",  placeholder: "e.g. Core System Renewal Phase 3", required: true },
  { key: "due",        label: "Due date",          placeholder: "e.g. 2027-12-31",              required: true },
  { key: "scope",      label: "Scope & purpose",    placeholder: "e.g. Full renewal of the inventory system", required: true },
  { key: "assumption", label: "Assumptions",           placeholder: "e.g. Budget ¥50M, external vendors allowed" },
  { key: "success",    label: "Success criteria",           placeholder: "e.g. 99.9% uptime, migration within 3 months" },
];
const DYNAMIC_FIELDS = [
  { key: "owner",        label: "PM / PMO",          placeholder: "e.g. Makoto Tanaka", required: true },
  { key: "stakeholders", label: "Stakeholders",  placeholder: "e.g. CTO, IT Director, Vendor A" },
  { key: "approver",     label: "Approver / decision-maker", placeholder: "e.g. IT Director (final approval)" },
  { key: "team",         label: "Team composition",         placeholder: "e.g. 6 in-house + 8 external vendors" },
  { key: "risks",        label: "Key risks & concerns",  placeholder: "e.g. Vendor dependency, requirement-change risk" },
];

function InputBox({ field, value, onChange, axis, invalid }) {
  const [focused, setFocused] = useState(false);
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
        <span style={{ fontSize: 13, fontWeight: 600, color: NX.text }}>
          {field.label}{field.required && <span style={{ color: C.critical, marginLeft: 3 }}>*</span>}
        </span>
        {invalid && <span style={{ fontSize: 12, color: "#B42318", fontWeight: 600 }}>Required</span>}
      </div>
      <textarea value={value} onChange={e => onChange(field.key, e.target.value)} placeholder={field.placeholder} rows={2}
        onFocus={() => setFocused(true)} onBlur={() => setFocused(false)}
        style={{ border: `1.5px solid ${invalid ? "#D92D20" : (focused ? NX.accent : NX.line)}`, borderRadius: 14, padding: "11px 14px", fontSize: 14, color: NX.text, background: invalid ? "#FDE7E4" : "#F5F8FC", outline: "none", resize: "none", fontFamily: FONT, lineHeight: 1.6, transition: "border-color 0.15s" }} />
    </div>
  );
}

function CreateProjectModal({ visible, onClose, onCreated, nextCode }) {
  const [form, setForm] = useState({});
  const [fileStatus, setFileStatus] = useState(null);
  const [extractedGravity, setExtractedGravity] = useState(null); // ファイル取込で抽出されたnodes/edges候補
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState(null);
  const [invalidFields, setInvalidFields] = useState([]); // Not enteredの必須項目キー(送信を試みた後にのみ表示)
  const setField = (key, val) => {
    setForm(prev => ({ ...prev, [key]: val }));
    if (val?.trim?.()) setInvalidFields(prev => prev.filter(k => k !== key));
  };
  const REQUIRED_FIELDS = [
    { key: "name", label: "Project name" },
    { key: "due", label: "Due date" },
    { key: "scope", label: "Scope & purpose" },
    { key: "owner", label: "PM / PMO" },
  ];
  const missingFields = REQUIRED_FIELDS.filter(f => !form[f.key]?.trim?.());
  const canProceed = missingFields.length === 0;

  const handleFile = async (file) => {
    setFileStatus("loading");
    try {
      if (/\.doc$/i.test(file.name)) { setFileStatus("error"); return; } // old Word format is not supported
      const text = /\.docx$/i.test(file.name) ? await extractDocxText(file) : await file.text();
      if (!text || !text.trim()) { setFileStatus("error"); return; }
      const snippet = text.slice(0, 6000);
      const res = await fetch("/api/claude", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: "claude-sonnet-4-20250514", max_tokens: 1000,
          system: `Extract the project information in the following JSON format. Use an empty string for anything not found. Return JSON only. {"name":"","due":"","scope":"","assumption":"","success":"","owner":"","stakeholders":"","approver":"","team":"","risks":""}`,
          messages: [{ role: "user", content: `Extract the project information from the following file:\n\n${snippet}` }] }),
      });
      const data = await res.json();
      const raw = data.content?.[0]?.text || "{}";
      const parsed = JSON.parse(raw.replace(/```json|```/g, "").trim());
      setForm(prev => ({ ...prev, ...parsed }));

      // Ghost CSV取込と同じNode/Edge抽出をここでも行い、体制図と同様Can add Apply。
      // 精度は求めず、読み取れる範囲でベストエフォート。失敗しても項目抽出自体は成立させる。
      try {
        const exRes = await fetch("/api/claude", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ model: "claude-sonnet-4-6", max_tokens: 1500,
            system: buildGravityExtractionPrompt(["Project Management"]),
            messages: [{ role: "user", content: `File name: ${file.name}\nContent:\n${snippet}` }] }),
        });
        const exData = await exRes.json();
        const exRaw = exData.content?.[0]?.text || "{}";
        const extracted = JSON.parse(exRaw.replace(/```json|```/g, "").trim());
        if (extracted.nodes?.length || extracted.edges?.length) setExtractedGravity(extracted);
      } catch { /* 抽出失敗はサイレントに無視、項目抽出の成功を優先 */ }

      setFileStatus("done");
    } catch { setFileStatus("error"); }
  };

  const handleCreate = async () => {
    setCreateError(null);
    if (missingFields.length > 0) {
      setInvalidFields(missingFields.map(f => f.key));
      setCreateError(`These fields are empty: ${missingFields.map(f => f.label).join("、")}`);
      return;
    }
    setInvalidFields([]);
    setCreating(true);
    try {
      await new Promise(r => setTimeout(r, 500));
      const teamCount = parseInt((form.team || "").match(/\d+/)?.[0] || "5");
      const stakeList = (form.stakeholders || "").split(/[、,，]/).map(s => s.trim()).filter(Boolean);
      // Due dateが日付として解釈できない入力(例: "A")の場合、NaNのまま先へ進めてしまうと
      // 後続の描画処理が不安定になるため、ここで妥当な既定値(30日後)にフォールバックする。
      const parsedDue = new Date(form.due);
      const daysLeft = isNaN(parsedDue.getTime()) ? 30 : Math.max(10, Math.floor((parsedDue - new Date()) / 86400000));
      // Project State Contract(createEmptyProject)をベースに、フォーム入力分だけ上書きする。
      // 体制図(stakeholderNames)はPMも含め全ロールをブランクのままにする
      // (=StakeholderViewのhasNameロジックにより自動でグレーアウト表示される)。
      const newProject = createEmptyProject({
        id: Date.now(), code: nextCode, name: form.name, owner: form.owner,
        due: form.due, daysLeft, team: teamCount || 5,
        alerts: [{ level: "info", axis: "S", text: "Project registered — waiting for data" }],
        events: [{ date: new Date().toLocaleDateString("ja-JP", { month: "2-digit", day: "2-digit" }), type: "normal", text: "Project registered" }],
        stakeholders: [
          { name: form.owner, role: "PM", status: "active" },
          ...(form.approver ? [{ name: form.approver, role: "Approver", status: "active" }] : []),
          ...stakeList.slice(0, 3).map(s => ({ name: s, role: "Stakeholders", status: "active" })),
        ],
        gravity: mergeExtractedGravity(
          {
            nodes: [{ id: "Project Management", category: "Concept", orbit: 0, coupling: 1.0, depStr: 1.0, changeProb: 30, commFreq: 30, source: "core" }],
            edges: [],
            drift: { labels:["W1","W2","W3","W4","W5","W6","W7","W8"], plan:[100,87,74,61,48,35,22,9], actual:[100,100,100,100,100,100,100,100] },
          },
          extractedGravity
        ),
      });
      onCreated(newProject);
      setForm({}); setFileStatus(null); setExtractedGravity(null); setInvalidFields([]);
    } catch (e) {
      // 何が起きてもボタンが「Creating…」のまま固まらないようにする。
      // どこで失敗したかユーザ自身が分かるよう、実際のエラー内容も表示する。
      setCreateError(`Failed to create the project: ${e?.message || "Unknown error"}`);
      console.error("Project creation error:", e);
    } finally {
      setCreating(false);
    }
  };

  if (!visible) return null;
  return (
    <>
      <div onClick={onClose} style={{ position: "fixed", inset: 0, background: "rgba(13,21,48,0.32)", zIndex: 200, backdropFilter: "blur(2px)" }} />
      <div style={{ position: "fixed", top: "50%", left: "50%", transform: "translate(-50%, -50%)", width: 780, maxHeight: "calc(88vh / var(--ui-scale, 1))", background: C.bgCard, border: `1px solid ${NX.line}`, borderRadius: 28, boxShadow: "0 32px 80px rgba(15,47,196,0.20)", zIndex: 201, display: "flex", flexDirection: "column", overflow: "hidden" }}>
        {/* Header */}
        <div style={{ padding: "22px 28px", borderBottom: `1px solid ${NX.line}`, display: "flex", alignItems: "center", gap: 12 }}>
          <div>
            <div style={{ fontSize: 20, fontWeight: 700, color: NX.text }}>New project</div>
            <div style={{ fontSize: 12, color: NX.weak, fontFamily: FONT, marginTop: 2 }}>{nextCode}</div>
          </div>
          <div style={{ flex: 1 }} />
          <button onClick={onClose} style={{ background: "none", border: "none", cursor: "pointer", color: NX.weak, fontSize: 24 }}>×</button>
        </div>
        {/* Drop zone */}
        <div onDragOver={e => e.preventDefault()} onDrop={e => { e.preventDefault(); if (e.dataTransfer.files[0]) handleFile(e.dataTransfer.files[0]); }}
          style={{ margin: "18px 28px 0", padding: "16px 20px", border: `1.5px dashed ${fileStatus === "done" ? "#22A06B" : "#8FA8F0"}`, borderRadius: 20, background: fileStatus === "done" ? "#E1F4EC" : "#F5F8FC", display: "flex", alignItems: "center", gap: 12 }}>
          <span style={{ fontSize: 18 }}>{fileStatus === "loading" ? "⏳" : fileStatus === "done" ? "✅" : "📎"}</span>
          <div style={{ flex: 1 }}>
            <div style={{ fontSize: 14, fontWeight: 600, color: fileStatus === "done" ? "#0B6B53" : NX.text }}>
              {fileStatus === "loading" ? "AI is analyzing the file…" : fileStatus === "done" ? "Loaded — form filled in automatically" : "Drop a WBS, requirements doc or assumptions sheet here"}
            </div>
            <div style={{ fontSize: 12, color: NX.weak, marginTop: 2 }}>{fileStatus === "error" ? <span style={{ color: "#B42318" }}>Couldn't read that file. Use Word (.docx), CSV, TXT or Markdown — the old .doc format isn't supported.</span> : fileStatus === null && "Supports Word (.docx), CSV, TXT and Markdown"}</div>
          </div>
          <label style={{ fontSize: 13, fontWeight: 600, color: NX.pm, background: "#E4EBFD", border: "1px solid #CADCF7", borderRadius: 999, padding: "8px 16px", cursor: "pointer", flexShrink: 0 }}>
            Choose a file<input type="file" accept=".docx,.csv,.txt,.md" onChange={e => { if (e.target.files[0]) handleFile(e.target.files[0]); e.target.value = ""; }} style={{ display: "none" }} />
          </label>
        </div>
        {/* Form */}
        <div style={{ flex: 1, overflow: "auto", padding: "20px 28px 0" }}>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 28 }}>
            <div>
              <div style={{ display: "flex", alignItems: "center", gap: 6, marginBottom: 14, paddingBottom: 10, borderBottom: `1px solid ${NX.line}` }}>
                <span style={{ fontSize: 11, fontWeight: 600, color: NX.weak, fontFamily: FONT, letterSpacing: "0.06em", textTransform: "uppercase" }}>Static · Planning & control</span>
              </div>
              <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
                {STATIC_FIELDS.map(f => <InputBox key={f.key} field={f} value={form[f.key] || ""} onChange={setField} axis="S" invalid={invalidFields.includes(f.key)} />)}
              </div>
            </div>
            <div>
              <div style={{ display: "flex", alignItems: "center", gap: 6, marginBottom: 14, paddingBottom: 10, borderBottom: `1px solid ${NX.line}` }}>
                <span style={{ fontSize: 11, fontWeight: 600, color: NX.weak, fontFamily: FONT, letterSpacing: "0.06em", textTransform: "uppercase" }}>Dynamic · Organization & people</span>
              </div>
              <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
                {DYNAMIC_FIELDS.map(f => <InputBox key={f.key} field={f} value={form[f.key] || ""} onChange={setField} axis="D" invalid={invalidFields.includes(f.key)} />)}
              </div>
            </div>
          </div>
          <div style={{ height: 20 }} />
        </div>
        {/* Footer */}
        <div style={{ padding: "16px 28px", borderTop: `1px solid ${NX.line}`, display: "flex", flexDirection: "column", gap: 10, background: "#F5F8FC" }}>
          {createError && (
            <div style={{ fontSize: 13, color: "#B42318", background: "#FDE7E4", border: "1px solid #F6CBC5", borderRadius: 12, padding: "9px 14px" }}>
              {createError}
            </div>
          )}
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
          <div style={{ fontSize: 12, color: NX.weak }}><span style={{ color: "#D92D20" }}>*</span>  is required</div>
          <div style={{ display: "flex", gap: 8 }}>
            <button onClick={onClose} style={{ fontSize: 14, fontWeight: 600, color: NX.sub, background: "#fff", border: `1px solid ${NX.line}`, borderRadius: 999, padding: "10px 22px", fontFamily: FONT, cursor: "pointer" }}>Cancel</button>
            <button onClick={handleCreate} disabled={creating} style={{ fontSize: 14, fontWeight: 700, color: "#fff", background: creating ? NX.weak : NX.accent, border: "none", borderRadius: 999, padding: "10px 26px", fontFamily: FONT, cursor: creating ? "default" : "pointer", display: "flex", alignItems: "center", gap: 8 }}>
              {creating ? "Creating…" : "Register project"}
              {!creating && <svg width="12" height="12" viewBox="0 0 12 12" fill="none"><path d="M2 6h8M7 3l3 3-3 3" stroke="#fff" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /></svg>}
            </button>
          </div>
          </div>
        </div>
      </div>
    </>
  );
}

// ── Ghost 自動通知データ（Projectごと）──
const GHOST_PULSES = {
  1: [
    { id: 1, type: "semantic", text: "“Done” is defined differently by Vendor A and Mr. Tanaka", detail: "Mr. Tanaka: code merged  /  Vendor A: UAT approved, deployed to production", delay: 6000 },
    { id: 2, type: "gravity",  text: "Dependence on the “Approval” node is nearing a critical point", detail: "Coupling Score 5.0 — IT director absent, so there is a risk of a chain reaction", delay: 22000 },
    { id: 3, type: "drift",    text: "At this pace the completion forecast slips by 23 days", detail: "The gap between the actual and planned lines is widening", delay: 40000 },
  ],
  2: [
    { id: 4, type: "semantic", text: "“Phase complete” has no registered definition", detail: "Registering it in the Glossary prevents misalignment", delay: 8000 },
  ],
  3: [
    { id: 5, type: "gravity",  text: "The dependency structure is healthy", detail: "All nodes' Coupling Scores are below the threshold", delay: 10000 },
  ],
};

const PULSE_TYPE_STYLE = {
  semantic: { color: NX.pm,   bg: "#E4EBFD", icon: "◈", label: "Meaning drift" },
  gravity:  { color: "#B42318", bg: "#FDE7E4", icon: "⬡", label: "Gravity warning" },
  drift:    { color: NX.pm,    bg: "#E4EBFD", icon: "⟆", label: "Drift detected" },
};

// ── Ghost スライドイン通知コンポーネント ──
function GhostPulse({ pulse, onDismiss, onExpand }) {
  const [visible, setVisible] = useState(false);
  const [exiting, setExiting] = useState(false);
  const s = PULSE_TYPE_STYLE[pulse.type];

  useEffect(() => {
    const t = setTimeout(() => setVisible(true), 50);
    return () => clearTimeout(t);
  }, []);

  const dismiss = () => {
    setExiting(true);
    setTimeout(() => onDismiss(pulse.id), 550);
  };

  useEffect(() => {
    const t = setTimeout(dismiss, 8000);
    return () => clearTimeout(t);
  }, []);

  return (
    <div style={{
      position: "relative", zIndex: 300,
      width: 340,
      background: C.bgCard,
      border: `1px solid ${NX.line}`,
      borderRadius: 20,
      boxShadow: "0 16px 40px rgba(15,47,196,0.12), 0 2px 6px rgba(13,21,48,0.06)",
      padding: "14px 16px",
      cursor: "pointer",
      transform: exiting
        ? "translateX(0) translateY(-18px)"
        : visible
          ? "translateX(0) translateY(0)"
          : "translateX(330px) translateY(0)",
      opacity: visible && !exiting ? 1 : 0,
      filter: exiting ? "blur(3px)" : "blur(0px)",
      transition: exiting
        ? "transform 0.55s cubic-bezier(0.4,0,0.2,1), opacity 0.55s ease, filter 0.55s ease"
        : "transform 0.32s cubic-bezier(0.22,1,0.36,1), opacity 0.32s ease",
    }} onClick={() => { onExpand(pulse); dismiss(); }}>
      <div style={{ display: "flex", alignItems: "flex-start", gap: 8 }}>
        <div style={{ position: "relative", flexShrink: 0, marginTop: 2 }}>
          <div style={{ width: 8, height: 8, borderRadius: "50%", background: s.color }} />
          <div style={{ position: "absolute", inset: -3, borderRadius: "50%",
            border: `1px solid ${s.color}40`, animation: "ghostPing 2s ease-out infinite" }} />
        </div>
        <div style={{ flex: 1 }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 3 }}>
            <span style={{ fontSize: 11, fontWeight: 600, color: s.color, background: s.bg,
              padding: "3px 10px", borderRadius: 999, fontFamily: FONT }}>
              Metis AI · {s.label}
            </span>
            <button onClick={e => { e.stopPropagation(); dismiss(); }}
              style={{ background: "none", border: "none", color: C.textWeak, cursor: "pointer", fontSize: 18, lineHeight: 1, padding: "0 2px" }}>×</button>
          </div>
          <div style={{ fontSize: 13.5, color: NX.text, fontWeight: 600, lineHeight: 1.5, marginBottom: 4 }}>{pulse.text}</div>
          <div style={{ fontSize: 12, color: NX.sub, lineHeight: 1.5 }}>{pulse.detail}</div>
          <div style={{ fontSize: 11, color: NX.weak, marginTop: 8, fontFamily: FONT }}>
            Tap for details
          </div>
        </div>
      </div>
      <style>{`
        @keyframes ghostPing {
          0%   { transform: scale(1);   opacity: 0.6; }
          70%  { transform: scale(2.2); opacity: 0; }
          100% { transform: scale(2.2); opacity: 0; }
        }
      `}</style>
    </div>
  );
}

function GhostSearch({ project, visible, onClose, onApplyData, onApplyGravity, initialQuery, session, incoming }) {
  const [query, setQuery] = useState("");
  const [messages, setMessages] = useState([]);
  const [loading, setLoading] = useState(false);
  const [pendingAction, setPendingAction] = useState(null);
  const [pendingGravity, setPendingGravity] = useState(null); // ファイルから抽出したnodes/edges候補(確認待ち)
  const [isDragOver, setIsDragOver] = useState(false);
  const inputRef = useRef(null);
  const bottomRef = useRef(null);

  useEffect(() => {
    if (visible && inputRef.current) setTimeout(() => inputRef.current?.focus(), 80);
    if (!visible) { setMessages([]); setQuery(""); setPendingAction(null); }
  }, [visible]);
  useEffect(() => { bottomRef.current?.scrollIntoView({ behavior: "smooth" }); }, [messages]);
  // Ghost通知からの展開時、初期クエリをセット
  useEffect(() => {
    if (visible && initialQuery) setQuery(initialQuery);
  }, [visible, initialQuery]);

  const buildContext = (p) => {
    // 体制図: stakeholderChart(編集済み/CSV取込済み)を優先。未編集なら旧stakeholderNamesのみ参照。
    const chartNodes = p.stakeholderChart?.nodes || [];
    const filledRoles = chartNodes.filter(n => n.name);
    const stakeholderSummary = filledRoles.length
      ? filledRoles.map(n => {
          const label = (n.label || "").replace(/\n/g, "");
          const parts = [];
          if (n.scope) parts.push(`Scope:${n.scope}`);
          if (n.note) parts.push(`Notes:${n.note}`);
          if (n.isVendor) parts.push("External vendor");
          if (n.hasNote) parts.push("Has open issues");
          return `${label}=${n.name}${parts.length ? "(" + parts.join("/") + ")" : ""}`;
        }).join(" / ")
      : "Not entered";
    return `You are the AI assistant of the PMO Intelligence platform "Metis". Answer in ${aiLang()}, using the project data below.
For readability, always break the answer into paragraphs, with a blank line every 2-3 sentences. Do not cram everything into one paragraph; if there are several factors, explain each in its own paragraph. Do not use Markdown headings or decoration (such as # or **).
How to treat the team-structure data: each role's scope (Scope), notes, external-vendor flag and open-issue flag are qualitative signals of how important that person is. Numeric weighting is not designed yet, so do not treat them as a strict score; treat them as qualitative evidence: the more a person has a broad scope, many notes or open issues, and several important dependencies, the more likely they are important to running the project / a key person. Do not assert; give your grounds, for example "this person has many of these signals, so they may be a key person".
${p.code} ${p.name} / score ${p.score} (S:${p.staticScore} D:${p.dynamicScore}) / ${p.status} / PM:${p.owner} / ${p.daysLeft} days left / progress ${p.progress}%
Static: schedule${p.static?.schedule||0} tasks${p.static?.tasks||0} risk${p.static?.risk||0}
Dynamic: stakeholder${p.dynamic?.stakeholder||0} team${p.dynamic?.team||0} decision${p.dynamic?.decision||0}
Alerts: ${(p.alerts||[]).map(a=>`[${a.level}][${a.axis}]${a.text}`).join(" / ")}
Team structure (role=name, scope/notes/external vendor/open issue): ${stakeholderSummary}
Top Gravity nodes: ${(p.gravity?.nodes||[]).slice(0,3).map(n=>`${n.id}(coupling:${n.coupling})`).join(", ")}`;
  };

  const parseCSV = (text) => {
    const lines = text.split("\n").map(l=>l.trim()).filter(Boolean);
    const header = lines[0].split(",").map(s=>s.trim().toLowerCase());
    return { header, rows: lines.slice(1).map(l=>{ const c=l.split(","); return Object.fromEntries(header.map((h,i)=>[[h],c[i]?.trim()||""])); }) };
  };

  // ── Node/Edge抽出(Excel Edge Ontology準拠) ──
  // CSVの種別判定(schedule/stakeholders/unknown)とは独立して、
  // ファイル内容(表形式のサンプルテキスト、または議事録等の生の文章)から
  // Meaning的なNodes・エッジを抽出する。対象Projectの状況(buildContext)を
  // 併せて渡すことで、AIが「このProjectにとって重要か」を判断できるようにする。
  // 精度は求めず、読み取れる範囲でベストエフォートに構造化する。
  // 結果は即座には反映せず、ユーザーの確認(action風メッセージ)を挟んでからApply。
  const runGravityExtraction = async (contentText, filename) => {
    if (!onApplyGravity) return;
    try {
      const existingIds = (project.gravity?.nodes || []).map(n => n.id);
      const projectContext = buildContext(project);
      const exRes = await fetch("/api/claude", { method:"POST", headers:{"Content-Type":"application/json"},
        body: JSON.stringify({ model:"claude-sonnet-4-6", max_tokens:1500,
          system: buildGravityExtractionPrompt(existingIds, projectContext),
          messages:[{ role:"user", content:`File name: ${filename}\nContent:\n${contentText.slice(0, 6000)}` }] }) });
      const exData = await exRes.json();
      const exRaw = exData.content?.[0]?.text || "{}";
      const exClean = exRaw.replace(/```json|```/g,"").trim();
      const extracted = JSON.parse(exClean);
      const nodeCount = extracted.nodes?.length || 0;
      const edgeCount = extracted.edges?.length || 0;
      if (nodeCount || edgeCount) {
        setPendingGravity({ extracted, filename });
        setMessages(prev=>[...prev, { role:"gravity_action", nodeCount, edgeCount,
          highCount: (extracted.nodes||[]).filter(n=>n.importance==="high").length }]);
      } else {
        setMessages(prev=>[...prev, { role:"assistant", text:"No new elements that could be added to the Semantic Space were found in this file." }]);
      }
    } catch (e) {
      // 抽出失敗はサイレントに無視(CSV種別判定自体は成功している場合、ここで会話を止めない)
    }
  };

  const detectAndProcess = async (csvText, filename) => {
    const { header, rows } = parseCSV(csvText);
    const headerStr = header.join(",");
    setMessages(prev=>[...prev, { role:"file", text:`📎 ${filename}（${rows.length} rows)` }]);
    setLoading(true);

    try {
      const res = await fetch("/api/claude", { method:"POST", headers:{"Content-Type":"application/json"},
        body: JSON.stringify({ model:"claude-sonnet-4-6", max_tokens:1500,
          system:`You are an AI that decides what a CSV file is for and, where possible, extracts normalized data. Reply with JSON only (no preface or explanation).
The result must be one of: "schedule" (WBS, Gantt chart, schedule), "stakeholders" (org chart, team structure, role list), "unknown" (cannot tell)

When type is "schedule", also return a tasks array in this format (reasonable guesses are fine for anything you cannot read; accuracy may be low):
tasks: [{"id":"t1","name":"task name","assignee":"assignee name (empty string if unknown)","start":"YYYY-MM-DD","end":"YYYY-MM-DD","progress":number 0-100,"status":"done|active|delay|pending"}]

JSON format to return: {"type":"schedule","message":"...","confidence":"high","tasks":[...]} (the tasks key may be omitted for stakeholders/unknown). Write "message" in ${aiLang()}.`,
          messages:[{ role:"user", content:`CSV header: ${headerStr}
First 15 of ${rows.length} rows: ${rows.slice(0,15).map(r=>Object.values(r).join(",")).join(" / ")}` }] }) });
      const data = await res.json();
      const raw = data.content?.[0]?.text || "{}";
      const clean = raw.replace(/```json|```/g,"").trim();
      const result = JSON.parse(clean);

      setPendingAction({ type: result.type, csvText, header, rows, filename, tasks: result.tasks || null });
      setMessages(prev=>[...prev, { role:"assistant", text: result.message || "File loaded." }]);

      if(result.type !== "unknown") {
        setMessages(prev=>[...prev, { role:"action", type: result.type, rows }]);
      }
    } catch(e) {
      setMessages(prev=>[...prev, { role:"assistant", text:"An error occurred while analyzing the file." }]);
    }

    const sampleText = rows.slice(0, 20).map(r => Object.entries(r).map(([k,v])=>`${k}:${v}`).join(" ")).join("\n");
    await runGravityExtraction(`Header: ${headerStr}\n${sampleText}`, filename);

    setLoading(false);
  };

  // .txt(議事録等、表形式でない生の文章)専用の処理。CSVとして無理に行分割せず、
  // 文章全体をそのままNodes/エッジ抽出に渡す。schedule/stakeholders判定は
  // 表形式データが前提のロジックのため、txtでは行わない。
  const detectAndProcessText = async (text, filename) => {
    setMessages(prev=>[...prev, { role:"file", text:`📎 ${filename}` }]);
    setLoading(true);
    await runGravityExtraction(text, filename);
    setMessages(prev=>[...prev, { role:"assistant", text:"File loaded. You can apply the extracted results from the card below." }]);
    setLoading(false);
  };

  const handleApplyGravity = () => {
    if (!pendingGravity) return;
    onApplyGravity(pendingGravity.extracted);
    setMessages(prev=>[...prev, { role:"assistant", text:`Added ${pendingGravity.extracted.nodes?.length||0}  nodes and ${pendingGravity.extracted.edges?.length||0}  edges to the Semantic Space. Accuracy is not guaranteed, so please check the result in Gravity View.` }]);
    setPendingGravity(null);
  };

  const handleFile = (file) => {
    if(!file) return;
    if (/\.docx$/i.test(file.name)) {
      // Word: テキストを抽出して、.txt(議事録等)と同じ取り込みへ流す。
      extractDocxText(file)
        .then(text => {
          if (!text) { setMessages(prev=>[...prev, { role:"assistant", text:"No text could be read from the Word file." }]); return; }
          detectAndProcessText(text, file.name);
        })
        .catch(() => setMessages(prev=>[...prev, { role:"assistant", text:"Failed to read the Word file (.docx). The old .doc format is not supported; please re-save as .docx." }]));
      return;
    }
    const reader = new FileReader();
    reader.onload = e => {
      if (file.name.toLowerCase().endsWith(".txt")) detectAndProcessText(e.target.result, file.name);
      else detectAndProcess(e.target.result, file.name);
    };
    reader.readAsText(file, "UTF-8");
  };

  // TopのDrop zoneから渡されたファイルを、Ghost内で直接ドロップした場合と同じ取り込みパイプラインへ流す。
  useEffect(() => {
    if (incoming?.files?.[0]) handleFile(incoming.files[0]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [incoming]);

  const handleDrop = (e) => {
    e.preventDefault(); setIsDragOver(false);
    const file = e.dataTransfer.files[0];
    if(file && /\.(csv|txt|docx)$/i.test(file.name)) handleFile(file);
    else setMessages(prev=>[...prev, { role:"assistant", text:"Please drop a CSV, txt or Word (.docx) file." }]);
  };

  const handleApply = (type, rows) => {
    onApplyData(type, rows, pendingAction?.tasks || null);
    setMessages(prev=>[...prev, { role:"assistant", text: type==="schedule" ? "Applied to the schedule view. Check it on Top." : "Applied the org chart to the Team tab." }]);
    setPendingAction(null);
  };

  // 「記憶して」等の明示的なキーワードが含まれる発言だけを記憶判定の対象にする。
  // 通常の質問・雑談にまで毎回APIコールをAddすると、レイテンシとコストが無駄に
  // 乗ってしまうため、ここで安価なキーワードマッチにより事前に絞り込む。
  const MEMORY_TRIGGER_RE = /remember|keep in mind|note (this|that|it)|make a note|save (this|that|it)|don't forget|記憶し|覚えてお|覚えとい|メモし|記録し|忘れないで|反映して|反映し(て|とい)|semantic\s*space|セマンティックスペース/i;

  // ユーザーのチャット発言を、記憶すべき指示かどうか判定し、該当すれば
  // ファイル取込と同じ確認カード(gravity_action)を使ってGravity Viewへの反映候補を提示する。
  // Nodesには「誰が記憶したか」(Log in中のEmail)を付与する。
  const checkChatMemory = async (userText) => {
    if (!onApplyGravity) return;
    try {
      const existingIds = (project.gravity?.nodes || []).map(n => n.id);
      const projectContext = buildContext(project);
      const res = await fetch("/api/claude", { method:"POST", headers:{"Content-Type":"application/json"},
        body: JSON.stringify({ model:"claude-sonnet-4-6", max_tokens:1000,
          system: buildChatMemoryPrompt(existingIds, projectContext),
          messages:[{ role:"user", content: userText }] }) });
      const data = await res.json();
      const raw = data.content?.[0]?.text || "{}";
      const clean = raw.replace(/```json|```/g,"").trim();
      const result = JSON.parse(clean);

      if (result.intent === "status") {
        setMessages(prev=>[...prev, { role:"assistant", text:"Direct status updates are not ready yet. This can be remembered as a node: say “remember this” again." }]);
        return;
      }
      if (result.intent !== "remember") return;

      const savedBy = session?.user?.email || null;
      const nodes = (result.nodes || []).map(n => ({ ...n, createdBy: savedBy }));
      const edges = result.edges || [];
      if (!nodes.length && !edges.length) return;

      setPendingGravity({ extracted: { nodes, edges }, filename: "Memory from chat" });
      setMessages(prev=>[...prev, { role:"gravity_action", nodeCount: nodes.length, edgeCount: edges.length,
        highCount: nodes.filter(n=>n.importance==="high").length, savedBy }]);
    } catch (e) {
      // 記憶判定の失敗はサイレントに無視(通常の応答自体は成功しているため会話を止めない)
    }
  };

  const handleSend = async () => {
    if (!query.trim() || loading) return;
    const q = query; setMessages(prev => [...prev, { role:"user", text:q }]); setQuery(""); setLoading(true);
    if (inputRef.current) inputRef.current.style.height = "auto";

    // ストリーミング用の空アシスタントメッセージを先にAdd
    const streamId = Date.now();
    setMessages(prev => [...prev, { role:"assistant", text:"", streaming:true, id:streamId }]);

    try {
      const res = await fetch("/api/claude", { method:"POST", headers:{"Content-Type":"application/json"},
        body: JSON.stringify({ model:"claude-sonnet-4-6", max_tokens:1000, system:buildContext(project), stream:true,
          messages:[...messages.filter(m=>m.role==="user"||m.role==="assistant").map(m=>({ role:m.role==="user"?"user":"assistant", content:m.text })), { role:"user", content:q }] }) });

      if (!res.body) throw new Error("no stream");
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      let fullText = "";

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const lines = buf.split("\n");
        buf = lines.pop(); // 不完全な行は次回に回す
        for (const line of lines) {
          if (!line.startsWith("data: ")) continue;
          const payload = line.slice(6);
          if (payload === "[DONE]") continue;
          try {
            const evt = JSON.parse(payload);
            if (evt.type === "content_block_delta" && evt.delta?.text) {
              fullText += evt.delta.text;
              setMessages(prev => prev.map(m => m.id === streamId ? { ...m, text: fullText } : m));
            }
          } catch {}
        }
      }
      setMessages(prev => prev.map(m => m.id === streamId ? { ...m, streaming:false } : m));
      if (!fullText) {
        setMessages(prev => prev.map(m => m.id === streamId ? { ...m, text:"An error occurred.", streaming:false } : m));
      } else {
        if (MEMORY_TRIGGER_RE.test(q)) await checkChatMemory(q);
      }
    } catch {
      setMessages(prev => prev.map(m => m.id === streamId ? { ...m, text:"An error occurred.", streaming:false } : m));
    } finally { setLoading(false); }
  };

  if (!visible) return null;
  return (
    <>
      <div onClick={onClose} style={{ position:"fixed", inset:0, background:"rgba(13,21,48,0.28)", zIndex:100, backdropFilter:"blur(1px)" }} />
      <div
        onDragOver={e=>{e.preventDefault();setIsDragOver(true);}}
        onDragLeave={()=>setIsDragOver(false)}
        onDrop={handleDrop}
        style={{ position:"fixed", top:"50%", left:"50%", transform:"translate(-50%,-50%)", width:600, maxHeight:"calc(70vh / var(--ui-scale, 1))", background: isDragOver?"#EEF3FF":"#FFFFFF", border:`1.5px solid ${isDragOver?C.human:NX.line}`, borderRadius:28, boxShadow:"0 28px 72px rgba(15,47,196,0.18)", zIndex:101, display:"flex", flexDirection:"column", overflow:"hidden", transition:"border-color 0.15s, background 0.15s" }}>

        {/* ヘッダー */}
        <div style={{ padding:"18px 22px", borderBottom:`1px solid ${NX.line}`, display:"flex", alignItems:"center", gap:10 }}>
          <div style={{ width:9, height:9, borderRadius:"50%", background:"#22A06B" }} />
          <span style={{ fontSize:16, fontWeight:700, color:NX.text, fontFamily: FONT }}>Metis AI</span>
          <span style={{ fontSize:12, color:NX.weak, marginLeft:4 }}>{project.code}  in context</span>
          <div style={{ flex:1 }} />
          <button onClick={onClose} style={{ background:"none", border:"none", cursor:"pointer", color:NX.weak, fontSize:22 }}>×</button>
        </div>

        {/* メッセージエリア */}
        <div style={{ flex:1, overflow:"auto", padding:"14px 16px", display:"flex", flexDirection:"column", gap:12, minHeight:120 }}>
          {messages.length === 0 && (
            <div style={{ textAlign:"center", paddingTop:16 }}>
              <div style={{ fontSize:13, color:NX.sub, marginBottom:16 }}>Metis diagnoses the state and answers</div>
              <div style={{ display:"flex", flexWrap:"wrap", gap:6, justifyContent:"center", marginBottom:14 }}>
                {["Why is the Approval node's Gravity high?","Which dependency is the riskiest?","What causes the drift in Drift View?","Where is intervention most effective?"].map(hint => (
                  <button key={hint} onClick={()=>setQuery(hint)} style={{ fontSize:12.5, fontWeight:500, color:NX.pm, background:"#E4EBFD", border:"1px solid #CADCF7", borderRadius:999, padding:"7px 14px", fontFamily: FONT, cursor:"pointer" }}>{hint}</button>
                ))}
              </div>
              {/* ドロップヒント */}
              <div style={{ fontSize:12, color:NX.weak, borderTop:`1px dashed ${C.border}`, paddingTop:12, marginTop:4 }}>
                You can drop CSV, txt or Word files.
              </div>
            </div>
          )}

          {messages.map((m, i) => {
            if(m.role==="file") return (
              <div key={i} style={{ display:"flex", justifyContent:"flex-end" }}>
                <div style={{ padding:"8px 14px", borderRadius:"16px 16px 4px 16px", background:C.human, color:"#fff", fontSize:12.5 }}>{m.text}</div>
              </div>
            );
            if(m.role==="action") return (
              <div key={i} style={{ background:C.bgCard, border:`1px solid ${C.border}`, borderRadius:16, padding:"12px 14px", display:"flex", alignItems:"center", gap:10 }}>
                <span style={{ fontSize:13, color:NX.text, flex:1 }}>
                  {m.type==="schedule" ? `${m.rows.length} tasks will be applied to the schedule view` : `${m.rows.length} roles will be applied to Team`}
                </span>
                <button onClick={()=>handleApply(m.type, m.rows)}
                  style={{ padding:"8px 16px", background:C.human, color:"#fff", border:"none", borderRadius:999, fontSize:12.5, fontWeight:600, fontFamily: FONT, cursor:"pointer" }}>
                  Apply
                </button>
                <button onClick={()=>setPendingAction(null)}
                  style={{ padding:"8px 14px", background:"#fff", color:NX.sub, border:`1px solid ${NX.line}`, borderRadius:999, fontSize:12.5, fontFamily: FONT, cursor:"pointer" }}>
                  Cancel
                </button>
              </div>
            );
            if(m.role==="gravity_action") return (
              <div key={i} style={{ background:C.bgCard, border:`1px solid ${C.border}`, borderRadius:16, padding:"12px 14px" }}>
                <div style={{ fontSize:13, color:NX.text, marginBottom: (m.highCount || m.savedBy) ? 4 : 8 }}>
                  Can add  {m.nodeCount} nodes and {m.edgeCount} edge candidates to the Semantic Space
                </div>
                {m.highCount > 0 && (
                  <div style={{ fontSize:12, color:"#B42318", marginBottom:4 }}>
                    Of these, judged high importance: {m.highCount}
                  </div>
                )}
                {m.savedBy && (
                  <div style={{ fontSize:12, color:NX.weak, marginBottom:8 }}>
                    Saved by: {m.savedBy}
                  </div>
                )}
                <div style={{ display:"flex", gap:10 }}>
                  <button onClick={handleApplyGravity}
                    style={{ padding:"8px 16px", background:C.human, color:"#fff", border:"none", borderRadius:999, fontSize:12.5, fontWeight:600, fontFamily: FONT, cursor:"pointer" }}>
                    Apply to Gravity View
                  </button>
                  <button onClick={()=>setPendingGravity(null)}
                    style={{ padding:"8px 14px", background:"#fff", color:NX.sub, border:`1px solid ${NX.line}`, borderRadius:999, fontSize:12.5, fontFamily: FONT, cursor:"pointer" }}>
                    Cancel
                  </button>
                </div>
              </div>
            );
            return (
              <div key={i} style={{ display:"flex", justifyContent:m.role==="user"?"flex-end":"flex-start" }}>
                <div style={{ maxWidth:"82%", padding:"10px 14px", borderRadius:m.role==="user"?"16px 16px 4px 16px":"16px 16px 16px 4px", background:m.role==="user"?C.human:C.bgCard, color:m.role==="user"?"#fff":C.text, fontSize:13.5, lineHeight:1.65, border:m.role==="user"?"none":`1px solid ${C.border}`, whiteSpace:"pre-wrap" }}>
                  {m.streaming && !m.text ? (
                    <span style={{ display:"flex", gap:4, padding:"2px 0" }}>{[0,1,2].map(d=><span key={d} style={{ width:5, height:5, borderRadius:"50%", background:C.weak, display:"inline-block", animation:`pulse 1.2s ease-in-out ${d*0.2}s infinite` }}/>)}</span>
                  ) : (
                    <>
                      {m.text}
                      {m.streaming && <span style={{ display:"inline-block", width:2, height:12, background:C.human, marginLeft:2, verticalAlign:"middle", animation:"blink 0.9s step-end infinite" }} />}
                    </>
                  )}
                </div>
              </div>
            );
          })}
          <div ref={bottomRef} />
        </div>

        {/* 入力エリア */}
        <div style={{ padding:"14px 18px", borderTop:`1px solid ${NX.line}`, display:"flex", flexDirection:"column", gap:6 }}>
          {/* ドラッグオーバー時のハイライト */}
          {isDragOver && (
            <div style={{ textAlign:"center", fontSize:11, color:C.human, fontWeight:600, padding:"4px 0" }}>Drop here</div>
          )}
          <div style={{ display:"flex", gap:8, alignItems:"center" }}>
            {/* ファイル選択ボタン */}
            <label style={{ flexShrink:0, width:40, height:40, borderRadius:999, border:`1px solid ${C.border}`, display:"flex", alignItems:"center", justifyContent:"center", cursor:"pointer", color:C.textWeak, fontSize:14 }} title="Choose a file (CSV, txt, Word)">
              📎
              <input type="file" accept=".csv,.txt,.docx" style={{ display:"none" }} onChange={e=>handleFile(e.target.files[0])}/>
            </label>
            <textarea ref={inputRef} value={query} onChange={e=>setQuery(e.target.value)}
              onKeyDown={e=>{ if(e.key==="Enter"&&!e.shiftKey&&!e.nativeEvent.isComposing){e.preventDefault();handleSend();} }}
              placeholder="Ask about the project… (Shift+Enter for a new line)"
              rows={1}
              style={{ flex:1, border:`1px solid ${NX.line}`, borderRadius:20, padding:"10px 16px", fontSize:13.5, color:C.text, background:C.bgCard, outline:"none", fontFamily: FONT, resize:"none", lineHeight:1.5, maxHeight:120, overflowY:"auto" }}
              onFocus={e=>e.target.style.borderColor=C.human} onBlur={e=>e.target.style.borderColor=C.border}
              onInput={e=>{ e.target.style.height="auto"; e.target.style.height=Math.min(e.target.scrollHeight,120)+"px"; }}/>
            <button onClick={handleSend} disabled={!query.trim()||loading}
              style={{ width:40, height:40, borderRadius:999, border:"none", background:query.trim()&&!loading?C.human:C.border, cursor:query.trim()&&!loading?"pointer":"default", display:"flex", alignItems:"center", justifyContent:"center", flexShrink:0 }}>
              <svg width="14" height="14" viewBox="0 0 14 14" fill="none"><path d="M1 7h12M8 2l5 5-5 5" stroke="#fff" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"/></svg>
            </button>
          </div>
        </div>
        <style>{`@keyframes pulse{0%,100%{opacity:.3;transform:scale(.8)}50%{opacity:1;transform:scale(1)}} @keyframes blink{0%,50%{opacity:1}51%,100%{opacity:0}}`}</style>
      </div>
    </>
  );
}


// ── Log in画面 ──
// メール+PasswordでのLog in・Sign up。Supabase Authを使用する。
// 未Log in時、最初に表示するスライドショー。「体験→価値実感→登録」の導線を作る。
// 画像は実スクリーンショット差し替え前提のプレースホルダー(CSSモックアップ)。
// 未Log in時、最初に表示するスライドショー。「体験→価値実感→登録」の導線を作る。
// トーンは本体UI(ライトテーマ)とあえて分離し、入口だけPalantir/Anduril的な
// ダーク×ヘアライン×単色アクセントの「測定機器」的な世界観にする。
// 画像は実スクリーンショット差し替え前提のプレースホルダー(SVGモックアップ)。
const OB = {
  bg:      "#F2F5FA",
  panel:   "#2257F0",
  line:    "#DCE3EE",
  lineSoft:"rgba(255,255,255,0.28)",
  text:    "#0D1530",
  textMid: "#4A5570",
  textWeak:"#7A86A0",
  accent:  "#2257F0",
};

// 四隅のL字フレームマーカー(測定器・照準器のような枠)
function CornerMarks({ inset = 20, size = 14, color = "rgba(255,255,255,0.55)" }) {
  const s = size, st = 1;
  const corner = (top, left, rot) => (
    <div style={{ position: "absolute", top, left, width: s, height: s, transform: `rotate(${rot}deg)` }}>
      <div style={{ position: "absolute", top: 0, left: 0, width: s, height: st, background: color }} />
      <div style={{ position: "absolute", top: 0, left: 0, width: st, height: s, background: color }} />
    </div>
  );
  return (
    <>
      {corner(inset, inset, 0)}
      {corner(inset, undefined, 90)}
      <div style={{ position: "absolute", top: inset, right: inset, width: s, height: s }}>
        <div style={{ position: "absolute", top: 0, right: 0, width: s, height: st, background: color }} />
        <div style={{ position: "absolute", top: 0, right: 0, width: st, height: s, background: color }} />
      </div>
      <div style={{ position: "absolute", bottom: inset, left: inset, width: s, height: s }}>
        <div style={{ position: "absolute", bottom: 0, left: 0, width: s, height: st, background: color }} />
        <div style={{ position: "absolute", bottom: 0, left: 0, width: st, height: s, background: color }} />
      </div>
      <div style={{ position: "absolute", bottom: inset, right: inset, width: s, height: s }}>
        <div style={{ position: "absolute", bottom: 0, right: 0, width: s, height: st, background: color }} />
        <div style={{ position: "absolute", bottom: 0, right: 0, width: st, height: s, background: color }} />
      </div>
    </>
  );
}

// ゆらゆら揺れるナレッジグラフ(装飾用アンビエントアニメーション)。
// 実際のGravityViewで使われている配色(紫系=Concept/Artifact、緑=Organization、
// エッジは紫のグラデーション)をそのまま踏襲する。
// パフォーマンスのため、Reactのstateではなくrefで直接SVG要素を更新する(毎フレームの再レンダーを避ける)。
const FG_NODE_COLOR = { purple: "#C9A2F5", green: "#7AF4C1", blue: "#BFD9FF" };
const FG_EDGE_GRAY = "#FFFFFF";

function FloatingGraph() {
  const svgRef = useRef(null);
  const rafRef = useRef(null);

  // 疑似乱数(シード固定・再現可能)で90Nodes程度をクラスタ状に散らし、
  // 近傍への接続+少数の橋渡し接続でObsidianのグラフビューのような密なメッシュを作る。
  // 色は実際のGravityViewの配色(紫=Concept/Artifact系、緑=Organization系)を踏襲。
  const { nodes, edges } = useMemo(() => {
    let seed = 42;
    const rand = () => {
      seed |= 0; seed = (seed + 0x6D2B79F5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };

    const N = 90;
    const clusters = [[130, 140], [350, 120], [110, 350], [370, 350], [240, 240], [240, 90]];
    const rawNodes = [];
    for (let i = 0; i < N; i++) {
      const c = clusters[Math.floor(rand() * clusters.length)];
      const radius = 55 + rand() * 70;
      const angle = rand() * Math.PI * 2;
      const x = Math.max(20, Math.min(460, c[0] + Math.cos(angle) * radius * Math.sqrt(rand())));
      const y = Math.max(20, Math.min(460, c[1] + Math.sin(angle) * radius * Math.sqrt(rand())));
      rawNodes.push({ id: `n${i}`, x, y });
    }

    // 各Nodesを近傍4〜6と接続(KNN風、密度を高めに)。重複エッジは除外。
    const edgeSet = new Set();
    const es = [];
    const dist2 = (a, b) => (a.x - b.x) ** 2 + (a.y - b.y) ** 2;
    rawNodes.forEach((n, i) => {
      const nearest = rawNodes
        .map((m, j) => ({ j, d: i === j ? Infinity : dist2(n, m) }))
        .sort((a, b) => a.d - b.d)
        .slice(0, 4 + Math.floor(rand() * 3));
      nearest.forEach(({ j }) => {
        const key = i < j ? `${i}-${j}` : `${j}-${i}`;
        if (!edgeSet.has(key)) { edgeSet.add(key); es.push([i, j]); }
      });
    });
    // クラスタ間の橋渡し(まばらな長距離リンク)を少数Add
    for (let k = 0; k < 14; k++) {
      const i = Math.floor(rand() * N), j = Math.floor(rand() * N);
      if (i === j) continue;
      const key = i < j ? `${i}-${j}` : `${j}-${i}`;
      if (!edgeSet.has(key)) { edgeSet.add(key); es.push([i, j]); }
    }

    // 次数(接続本数)を集計し、多いNodesほど大きく・コア色にする
    const degree = new Array(N).fill(0);
    es.forEach(([a, b]) => { degree[a]++; degree[b]++; });
    const maxDeg = Math.max(...degree);

    const ns = rawNodes.map((n, i) => {
      const d = degree[i];
      const isHub = d >= maxDeg - 1 && d >= 5;
      const roll = rand();
      const kind = roll < 0.4 ? "purple" : roll < 0.72 ? "green" : "blue";
      return {
        ...n,
        r: isHub ? 6.5 : 2 + Math.min(d, 6) * 0.55,
        kind,
        phaseX: (i * 1.7) % (Math.PI * 2),
        phaseY: (i * 2.3 + 1) % (Math.PI * 2),
        freqX: 0.00035 + (i % 5) * 0.00006,
        freqY: 0.00028 + (i % 4) * 0.00007,
        ampX: 3 + (i % 3) * 2,
        ampY: 3 + (i % 4) * 1.8,
      };
    });
    const esWithWeight = es.map(([a, b]) => {
      const w = degree[a] + degree[b] >= maxDeg + 3 ? 0 : degree[a] + degree[b] >= 6 ? 1 : degree[a] + degree[b] >= 4 ? 2 : 3;
      return [`n${a}`, `n${b}`, w];
    });

    return { nodes: ns, edges: esWithWeight };
  }, []);

  const circleRefs = useRef({});
  const lineRefs = useRef([]);

  useEffect(() => {
    const prefersReduced = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const positions = {};
    nodes.forEach(n => { positions[n.id] = { x: n.x, y: n.y }; });

    const applyStatic = () => {
      nodes.forEach(n => {
        const el = circleRefs.current[n.id];
        if (el) { el.setAttribute("cx", n.x); el.setAttribute("cy", n.y); }
      });
      edges.forEach(([a, b], i) => {
        const el = lineRefs.current[i];
        if (el) {
          el.setAttribute("x1", positions[a].x); el.setAttribute("y1", positions[a].y);
          el.setAttribute("x2", positions[b].x); el.setAttribute("y2", positions[b].y);
        }
      });
    };

    if (prefersReduced) { applyStatic(); return; }

    const tick = (t) => {
      nodes.forEach(n => {
        const dx = Math.sin(t * n.freqX + n.phaseX) * n.ampX;
        const dy = Math.cos(t * n.freqY + n.phaseY) * n.ampY;
        positions[n.id] = { x: n.x + dx, y: n.y + dy };
        const el = circleRefs.current[n.id];
        if (el) { el.setAttribute("cx", positions[n.id].x); el.setAttribute("cy", positions[n.id].y); }
      });
      edges.forEach(([a, b], i) => {
        const el = lineRefs.current[i];
        if (el) {
          el.setAttribute("x1", positions[a].x); el.setAttribute("y1", positions[a].y);
          el.setAttribute("x2", positions[b].x); el.setAttribute("y2", positions[b].y);
        }
      });
      rafRef.current = requestAnimationFrame(tick);
    };
    rafRef.current = requestAnimationFrame(tick);
    return () => { if (rafRef.current) cancelAnimationFrame(rafRef.current); };
  }, [nodes, edges]);

  return (
    <svg ref={svgRef} width="100%" height="100%" viewBox="0 0 480 480" style={{ position: "absolute", inset: 0 }}>
      <circle cx="240" cy="240" r="215" fill="none" stroke={OB.lineSoft} strokeWidth="1" strokeDasharray="2,7" />
      {edges.map(([a, b, w], i) => (
        <line key={i} ref={(el) => (lineRefs.current[i] = el)}
          stroke={FG_EDGE_GRAY} strokeWidth={w === 0 ? 1.3 : w === 1 ? 1 : 0.7}
          opacity={w === 0 ? 0.55 : w === 1 ? 0.42 : w === 2 ? 0.32 : 0.22} />
      ))}
      {nodes.map(n => (
        <circle key={n.id} ref={(el) => (circleRefs.current[n.id] = el)}
          r={n.r} fill={FG_NODE_COLOR[n.kind]}
          opacity={n.r >= 6 ? 1 : 0.85} />
      ))}
    </svg>
  );
}

function OnboardingSlideshow({ onFinish, onSkipToLogin }) {
  const slides = [
    {
      title: "What is Metis?",
      body: "The biggest obstacle in running a project is the invisible structure of relationships: what depends on what, who really holds decision power, where information gets stuck. Metis makes that structure visible with AI.",
    },
    {
      title: "Graph the organization's structure",
      body: "PMs, key people, decision-makers, requirements, deliverables, processes, schedules. The links between everything that shapes a project are drawn as a single graph that shows the whole picture at a glance.",
    },
    {
      title: "Notice the signs of change early",
      body: "The same word means different things to different people. Information piles up with certain people and stops there. Metis quietly detects such structural traits and early signs of risk, and tells you.",
    },
    {
      title: "Start with your own project",
      body: "Turn a real project into data and try it on the spot. Register as a tester to get started right away.",
    },
  ];
  const [idx, setIdx] = useState(0);
  const isLast = idx === slides.length - 1;
  const s = slides[idx];

  const jpFont = FONT;
  const enFont = FONT;

  return (
    <div style={{ height: "100%", width: "100%", display: "flex", background: OB.bg, fontFamily: jpFont, overflow: "hidden" }}>
      {/* 左: ゆらゆら揺れるナレッジグラフ(常時アニメーション、スライド切替の影響を受けない) */}
      <div style={{ position: "relative", flex: "0 0 58%", background: `linear-gradient(160deg, ${NX.rail1}, ${NX.rail2})`, overflow: "hidden", borderRadius: "0 32px 32px 0" }}>
        <FloatingGraph />
        <div style={{ position: "absolute", top: 26, left: 32, pointerEvents: "none" }}>
          <svg width="88" height="37" viewBox="0 0 420 200" style={{ display: "block" }}>
            <g transform="translate(80,100)" stroke="#FFFFFF" strokeWidth="7.65" fill="none" strokeLinejoin="miter">
              <polygon points="-44.1,0 0,-44.1 44.1,0 0,44.1" />
              <polygon points="0,0 44.1,-44.1 88.2,0 44.1,44.1" />
            </g>
            <text x="200" y="122" fontFamily="Inter,sans-serif" fontWeight="700" fontSize="72" letterSpacing="1" fill="#FFFFFF">Metis</text>
          </svg>
        </div>
        <div style={{ pointerEvents: "none" }}>
          <CornerMarks />
        </div>
      </div>

      {/* 右: テキスト・ナビゲーション */}
      <div style={{ flex: "1 1 42%", display: "flex", flexDirection: "column", justifyContent: "space-between", padding: "48px 64px" }}>
        <div style={{ height: 11 }} />

        <div>
          <div style={{ fontFamily: enFont, fontSize: 34, fontWeight: 700, letterSpacing: "-0.01em", color: OB.text, lineHeight: 1.25, marginBottom: 20, maxWidth: 380 }}>
            {s.title}
          </div>
          <div style={{ fontSize: 15, color: OB.textMid, lineHeight: 1.8, maxWidth: 400 }}>
            {s.body}
          </div>
        </div>

        <div>
          <div style={{ display: "flex", gap: 6, marginBottom: 24 }}>
            {slides.map((_, i) => (
              <div key={i} style={{ width: i === idx ? 24 : 8, height: 8, borderRadius: 999, background: i === idx ? OB.accent : OB.line, transition: "width 0.2s" }} />
            ))}
          </div>

          <div style={{ display: "flex", gap: 10, marginBottom: 18 }}>
            {idx > 0 && (
              <button onClick={() => setIdx(idx - 1)}
                style={{ fontFamily: enFont, fontSize: 14, fontWeight: 600, padding: "12px 24px", borderRadius: 999, border: `1px solid ${OB.line}`, background: "#fff", color: OB.textMid, cursor: "pointer" }}>
                Back
              </button>
            )}
            {!isLast && (
              <button onClick={() => setIdx(idx + 1)}
                style={{ fontFamily: enFont, fontSize: 14, fontWeight: 600, padding: "12px 24px", borderRadius: 999, border: "none", background: OB.accent, color: "#fff", cursor: "pointer", flex: 1 }}>
                Next
              </button>
            )}
            {isLast && (
              <button onClick={onFinish}
                style={{ fontFamily: enFont, fontSize: 14, fontWeight: 700, padding: "13px 24px", borderRadius: 999, border: "none", background: OB.accent, color: "#fff", cursor: "pointer", flex: 1 }}>
                → Register as a tester
              </button>
            )}
          </div>

          <button onClick={onSkipToLogin}
            style={{ fontFamily: enFont, fontSize: 13, color: OB.textWeak, background: "none", border: "none", cursor: "pointer", textDecoration: "underline", padding: 0 }}>
            Already have an account?
          </button>
        </div>
      </div>
    </div>
  );
}

function LoginScreen({ initialMode = "signin", onBack }) {
  const [mode, setMode] = useState(initialMode); // signin | signup
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [info, setInfo] = useState(null);

  const handleSubmit = async (e) => {
    e.preventDefault();
    setLoading(true); setError(null); setInfo(null);
    try {
      if (mode === "signin") {
        const { error: err } = await supabase.auth.signInWithPassword({ email, password });
        if (err) throw err;
      } else {
        const { error: err } = await supabase.auth.signUp({ email, password });
        if (err) throw err;
        setInfo("Registered. If a confirmation email has arrived, open its link and then log in.");
      }
    } catch (err) {
      setError(err.message || "An error occurred");
    } finally {
      setLoading(false);
    }
  };

  return (
    <div style={{ height: "100%", display: "flex", alignItems: "center", justifyContent: "center", background: C.bg, fontFamily: FONT }}>
      <div style={{ width: 420, background: C.bgCard, border: `1px solid ${C.border}`, borderRadius: 28, padding: "40px 36px", boxShadow: "0 18px 48px rgba(15,47,196,0.08)" }}>
        <div style={{ fontSize: 26, fontWeight: 700, letterSpacing: "-0.01em", color: C.text, marginBottom: 4 }}>Metis</div>
        <div style={{ fontSize: 14, color: C.textWeak, marginBottom: 28 }}>{mode === "signin" ? "Log in" : "Sign up"}</div>

        <form onSubmit={handleSubmit}>
          <div style={{ marginBottom: 14 }}>
            <label style={{ fontSize: 12, fontWeight: 600, color: C.textMid, display: "block", marginBottom: 6 }}>Email</label>
            <input type="email" required value={email} onChange={e => setEmail(e.target.value)}
              style={{ width: "100%", boxSizing: "border-box", padding: "12px 14px", fontSize: 14, fontFamily: FONT, color: C.text, background: "#F5F8FC", border: `1px solid ${C.border}`, borderRadius: 12, outline: "none" }} />
          </div>
          <div style={{ marginBottom: 18 }}>
            <label style={{ fontSize: 12, fontWeight: 600, color: C.textMid, display: "block", marginBottom: 6 }}>Password</label>
            <input type="password" required minLength={6} value={password} onChange={e => setPassword(e.target.value)}
              style={{ width: "100%", boxSizing: "border-box", padding: "12px 14px", fontSize: 14, fontFamily: FONT, color: C.text, background: "#F5F8FC", border: `1px solid ${C.border}`, borderRadius: 12, outline: "none" }} />
          </div>

          {error && <div style={{ fontSize: 12.5, color: "#B42318", background: "#FDE7E4", border: "1px solid #F6CBC5", borderRadius: 12, padding: "10px 12px", marginBottom: 14 }}>{error}</div>}
          {info && <div style={{ fontSize: 12.5, color: "#1B43D6", background: "#E4EBFD", border: "1px solid #CADCF7", borderRadius: 12, padding: "10px 12px", marginBottom: 14 }}>{info}</div>}

          <button type="submit" disabled={loading}
            style={{ width: "100%", padding: "13px 0", fontSize: 14, fontWeight: 700, color: "#fff", background: loading ? C.textWeak : C.human, border: "none", borderRadius: 999, cursor: loading ? "default" : "pointer" }}>
            {loading ? "Processing…" : mode === "signin" ? "Log in" : "Sign up"}
          </button>
        </form>

        <div style={{ marginTop: 18, textAlign: "center" }}>
          <button onClick={() => { setMode(mode === "signin" ? "signup" : "signin"); setError(null); setInfo(null); }}
            style={{ fontSize: 13, color: C.textMid, background: "none", border: "none", cursor: "pointer", textDecoration: "underline", fontFamily: FONT }}>
            {mode === "signin" ? "Don't have an account?" : "Already have an account?"}
          </button>
        </div>
        {onBack && (
          <div style={{ marginTop: 10, textAlign: "center" }}>
            <button onClick={onBack}
              style={{ fontSize: 12.5, color: C.textWeak, background: "none", border: "none", cursor: "pointer", fontFamily: FONT }}>
              ← Back to “What is Metis?”
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

// ── Word(.docx)テキスト抽出 ──
// Addパッケージ無しで、ブラウザ標準(DecompressionStream / DOMParser)だけで word/document.xml を読む。
// 段落・表(セルは " | " 区切り)・タブ・改行を拾う。図・テキストボックス・ヘッダ/フッタ・コメントは対象外。旧形式(.doc)は非対応。
async function extractDocxText(file) {
  const buf = await file.arrayBuffer();
  const dv = new DataView(buf), u8 = new Uint8Array(buf);
  let eocd = -1;
  for (let i = u8.length - 22; i >= Math.max(0, u8.length - 65557); i--) { if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; } }
  if (eocd < 0) throw new Error("not a zip");
  const count = dv.getUint16(eocd + 10, true);
  let p = dv.getUint32(eocd + 16, true);
  let entry = null;
  for (let i = 0; i < count; i++) {
    if (dv.getUint32(p, true) !== 0x02014b50) break;
    const method = dv.getUint16(p + 10, true), csize = dv.getUint32(p + 20, true);
    const nlen = dv.getUint16(p + 28, true), elen = dv.getUint16(p + 30, true), clen = dv.getUint16(p + 32, true);
    const lho = dv.getUint32(p + 42, true);
    const name = new TextDecoder().decode(u8.subarray(p + 46, p + 46 + nlen));
    if (name === "word/document.xml") { entry = { method, csize, lho }; break; }
    p += 46 + nlen + elen + clen;
  }
  if (!entry) throw new Error("word/document.xml not found");
  const ln = dv.getUint16(entry.lho + 26, true), le = dv.getUint16(entry.lho + 28, true);
  const start = entry.lho + 30 + ln + le;
  const raw = u8.subarray(start, start + entry.csize);
  let xmlBytes;
  if (entry.method === 0) xmlBytes = raw;
  else if (entry.method === 8) {
    const ds = new Blob([raw]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
    xmlBytes = new Uint8Array(await new Response(ds).arrayBuffer());
  } else throw new Error("unsupported compression");
  const doc = new DOMParser().parseFromString(new TextDecoder("utf-8").decode(xmlBytes), "application/xml");
  const walk = (node) => {
    let t = "";
    for (const c of node.childNodes) {
      if (c.nodeType !== 1) continue;
      const n = c.localName;
      if (n === "t") t += c.textContent;
      else if (n === "tab") t += "\t";
      else if (n === "br" || n === "cr") t += "\n";
      else if (n === "p") t += walk(c) + "\n";
      else t += walk(c);
    }
    return t;
  };
  const body = doc.getElementsByTagNameNS("*", "body")[0];
  if (!body) throw new Error("no body");
  const lines = [];
  for (const c of body.childNodes) {
    if (c.nodeType !== 1) continue;
    if (c.localName === "p") lines.push(walk(c));
    else if (c.localName === "tbl") {
      for (const tr of c.childNodes) {
        if (tr.nodeType !== 1 || tr.localName !== "tr") continue;
        const cells = [];
        for (const tc of tr.childNodes) { if (tc.nodeType === 1 && tc.localName === "tc") cells.push(walk(tc).replace(/\n+/g, " ").trim()); }
        lines.push(cells.join(" | "));
      }
    }
  }
  return lines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

// ── Next best actions ──
// Projectの現状(アラート・DelayedTask・イベント・重力の高いNodes)をClaudeに渡し、次の一手を最大3件提案する。
function buildNextActionContext(p, gNodes) {
  const lines = [];
  lines.push(`${p.code || ""} ${p.name} / health ${to10(p.score)}/10 (Static ${to10(p.staticScore || 0)}, Dynamic ${to10(p.dynamicScore || 0)}) / state:${p.status} / PM:${p.owner || "unknown"} / ${p.daysLeft || 0} days left / progress ${p.progress || 0}%`);
  const al = (p.alerts || []).map(a => `[${a.level}] ${a.text}`);
  if (al.length) lines.push("Alerts: " + al.join(" / "));
  const late = (p.tasks || []).filter(t => t.status === "delay" || t.status === "active").map(t => `${t.name}(${t.status},${t.progress}%, owner ${t.assignee || "TBD"},〜${t.end})`);
  if (late.length) lines.push("In-progress / delayed tasks: " + late.slice(0, 8).join(" / "));
  const ev = (p.events || []).map(e => `${e.date} ${e.text}`);
  if (ev.length) lines.push("Recent events: " + ev.slice(0, 6).join(" / "));
  const top = [...gNodes].filter(n => n.orbit !== 0 && !n.glossary).sort((a, b) => (b.coupling || 0) - (a.coupling || 0)).slice(0, 6).map(n => n.label || n.id);
  if (top.length) lines.push("High-coupling nodes: " + top.join("、"));
  return lines.join("\n");
}

function NextActionsCard({ project, gNodes, cache, setCache }) {
  const entry = cache[project.id];
  const hasData = (project.alerts || []).length + (project.events || []).length + (project.tasks || []).length + Math.max(0, gNodes.length - 1) > 0;
  const load = async () => {
    setCache(c => ({ ...c, [project.id]: { status: "loading" } }));
    try {
      const res = await fetch("/api/claude", { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: "claude-sonnet-4-6", max_tokens: 900,
          system: `You are the assistant for the PMO Intelligence platform "Metis". From the project's current data, propose up to 3 things the PM should do next, highest priority first.
Go beyond predicting risk: state a concrete next move (who, what, how). Do not invent facts that are not in the data. Write in ${aiLang()}.
Reply with JSON only (no preface, no explanation, no code block): {"actions":[{"title":"an action in about 12 words","reason":"the evidence for it in about 15 words"}]}`,
          messages: [{ role: "user", content: buildNextActionContext(project, gNodes) }] }) });
      const data = await res.json();
      const raw = (data.content?.[0]?.text || "").replace(/```json|```/g, "").trim();
      const items = (JSON.parse(raw).actions || []).filter(a => a && a.title).slice(0, 3);
      if (!items.length) throw new Error("empty");
      setCache(c => ({ ...c, [project.id]: { status: "ok", items } }));
    } catch (e) {
      setCache(c => ({ ...c, [project.id]: { status: "error" } }));
    }
  };
  useEffect(() => {
    if (!entry && hasData) load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project.id]);
  const card = { border: `1px solid color-mix(in srgb, ${NX.accent} 18%, #ffffff)`, background: "#fff", borderRadius: 16, padding: "14px 16px", display: "flex", flexDirection: "column", gap: 4 };
  return (
    <div style={{ flex: "1 1 auto", boxSizing: "border-box", padding: "22px 24px", borderRadius: 24, background: `linear-gradient(160deg, color-mix(in srgb, ${NX.accent} 11%, #ffffff), #ffffff 70%)`, border: `1px solid color-mix(in srgb, ${NX.accent} 24%, #ffffff)` }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
        <h2 style={{ margin: 0, fontSize: 19, fontWeight: 700, color: NX.text }}>Next best actions</h2>
        {hasData && (
          <button type="button" onClick={load} disabled={entry?.status === "loading"} title="Refresh suggestions"
            style={{ padding: "4px 12px", borderRadius: 999, background: "#fff", border: `1px solid color-mix(in srgb, ${NX.accent} 30%, #ffffff)`, color: NX.accent, fontSize: 12.5, fontWeight: 600, cursor: entry?.status === "loading" ? "default" : "pointer", fontFamily: "inherit", opacity: entry?.status === "loading" ? 0.5 : 1 }}>↻ Refresh</button>
        )}
      </div>
      <p style={{ margin: "4px 0 12px", fontSize: 13.5, color: NX.sub }}>Beyond predicting risk, Metis proposes the next move</p>
      {!hasData && <div style={{ fontSize: 13.5, color: NX.weak, lineHeight: 1.6 }}>Add data (drop meeting notes or a schedule above) and Metis will suggest what to do next.</div>}
      {hasData && (!entry || entry.status === "loading") && <div style={{ fontSize: 13.5, color: NX.weak }}>Thinking…</div>}
      {hasData && entry?.status === "error" && <div style={{ fontSize: 13.5, color: NX.weak }}>Couldn't generate suggestions right now. Try Refresh.</div>}
      {entry?.status === "ok" && (
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          {entry.items.map((a, i) => (
            <div key={i} style={card}>
              <div style={{ fontSize: 14.5, fontWeight: 600, color: NX.text, lineHeight: 1.5 }}>{a.title}</div>
              {a.reason && <div style={{ fontSize: 13, color: NX.sub, lineHeight: 1.5 }}>{a.reason}</div>}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// Top画面のドロップ枠: Metisに資料を渡す最短の入口。受け取ったファイルはGhostの取り込みパイプラインへ渡す。
function DropZone({ onFiles, note }) {
  const [dragging, setDragging] = useState(false);
  const take = (list) => { setDragging(false); if (list && list.length) onFiles?.(list); };
  return (
    <label aria-label="Drop files here, or click to browse"
      onDragOver={e => { e.preventDefault(); setDragging(true); }}
      onDragLeave={() => setDragging(false)}
      onDrop={e => { e.preventDefault(); take(e.dataTransfer.files); }}
      style={{
        position: "relative", boxSizing: "border-box", flex: "0 1 420px", minWidth: 0, alignSelf: "center", display: "flex", alignItems: "center", gap: 12,
        padding: "12px 16px", borderRadius: 16, cursor: "pointer",
        background: `color-mix(in srgb, ${NX.accent} ${dragging ? 14 : 7}%, transparent)`,
        border: dragging ? `1.5px solid ${NX.accent}` : `1.5px dashed color-mix(in srgb, ${NX.accent} 38%, transparent)`,
      }}>
      <input type="file" multiple accept=".csv,.txt,.docx" onChange={e => { take(e.target.files); e.target.value = ""; }} style={{ position: "absolute", width: 1, height: 1, opacity: 0, overflow: "hidden" }} />
      <span aria-hidden="true" style={{ flex: "none", width: 38, height: 38, borderRadius: 12, display: "flex", alignItems: "center", justifyContent: "center", background: dragging ? NX.accent : `color-mix(in srgb, ${NX.accent} 14%, transparent)`, color: dragging ? "#fff" : NX.accent }}>
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M12 16V4M7 9l5-5 5 5" /><path d="M4 16v3a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-3" /></svg>
      </span>
      <span style={{ display: "flex", flexDirection: "column", gap: 1, minWidth: 0 }}>
        <span style={{ fontSize: 14, fontWeight: 600, color: NX.accent }}>Drop files here <span style={{ fontWeight: 500, color: NX.weak }}>or browse</span></span>
        <span style={{ fontSize: 12, lineHeight: 1.45, color: NX.weak }}>Meeting notes, schedules, org charts · Word, CSV, TXT</span>
        {note && <span style={{ marginTop: 4, padding: "4px 8px", borderRadius: 8, background: "rgba(34,160,107,0.12)", color: "#1F8A5C", fontSize: 12, fontWeight: 600, lineHeight: 1.4 }}>{note}</span>}
      </span>
    </label>
  );
}

// ═══════════════════════════════════════════════════════════════════
// Schedule — temporal structure model (planned / actual / target / baseline / dependency / confidence)
// Items are the unit; each item has its own dates AND its place in the dependency graph, so a slip
// propagates to everything downstream and the screen can show cause → effect, not just bars.
// ═══════════════════════════════════════════════════════════════════
const SCH_DAY = 86400000;
const schParse = (s) => { if (!s) return null; const [y, m, d] = String(s).slice(0, 10).split("-").map(Number); return (y && m && d) ? new Date(y, m - 1, d) : null; };
const schKey = (d) => d ? `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}` : "";
const schAdd = (d, n) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
const schDiff = (a, b) => Math.round((a.getTime() - b.getTime()) / SCH_DAY);   // a - b in days
const SCH_MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const schFmt = (d, withYear) => d ? `${SCH_MON[d.getMonth()]} ${d.getDate()}${withYear ? `, ${d.getFullYear()}` : ""}` : "—";
const schSigned = (n) => n > 0 ? `+${n}d` : n < 0 ? `−${Math.abs(n)}d` : "±0d";

// The sample projects keep their "today" derived from due − daysLeft so the demo stays consistent; real projects use the real date.
const schToday = (p) => {
  if (p.isSample && p.due && p.daysLeft) return schAdd(schParse(p.due), -p.daysLeft);
  const n = new Date(); return new Date(n.getFullYear(), n.getMonth(), n.getDate());
};

// Phase → node palette (Concept / Organization / Process / Issue / Artifact)
const SCH_PHASE_CAT = { plan: "Concept", requirements: "Concept", design: "Organization", build: "Process", test: "Issue", release: "Artifact" };
const SCH_CAT_ORDER = ["Concept", "Organization", "Process", "Issue", "Artifact"];
const schPhaseColor = (phase, idx) => CAT_NEW[SCH_PHASE_CAT[String(phase || "").toLowerCase()] || SCH_CAT_ORDER[idx % SCH_CAT_ORDER.length]];
const schInk = (hex) => { const n = parseInt(hex.slice(1), 16); const l = (0.299 * (n >> 16) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255)); return l > 150 ? NX.text : "#fff"; };

// Items a project has: explicit schedule if present, otherwise derived from the legacy task list (sequential assumption).
function schItemsOf(p) {
  if (p.schedule && Array.isArray(p.schedule.items) && p.schedule.items.length) return { items: p.schedule.items, derived: false };
  const tasks = (p.tasks || []).filter(t => t.start && t.end);
  const items = tasks.map((t, i) => {
    const isMs = t.start === t.end;
    const phase = /release/i.test(t.name) ? "Release" : /test/i.test(t.name) ? "Test" : /build/i.test(t.name) ? "Build" : /design/i.test(t.name) ? "Design" : "Plan";
    return {
      id: String(t.id || `t${i + 1}`), name: t.name, kind: isMs ? "milestone" : "task", phase, owner: t.assignee || "",
      plannedStart: t.start, plannedEnd: t.end, baselineStart: t.start, baselineEnd: t.end,
      actualStart: (t.progress > 0 || t.status === "done") ? t.start : "", actualEnd: t.status === "done" ? t.end : "",
      target: isMs && p.due ? p.due : "", progress: t.progress || 0, confidence: t.status === "done" ? 1 : t.status === "delay" ? 0.5 : 0.75,
      // infer the predecessor: the task that finishes latest without overlapping this one (no false slips from overlapping plans)
      deps: (() => { const c = tasks.filter((u, j) => j !== i && u.end <= t.start).sort((x, y) => y.end.localeCompare(x.end))[0]; return c ? [String(c.id || `t${tasks.indexOf(c) + 1}`)] : []; })(),
    };
  });
  return { items, derived: true };
}

// Forward pass over the dependency graph. delays = {itemId: extraDays} drives the what-if preview.
function schCompute(items, today, delays = {}) {
  const byId = Object.fromEntries(items.map(i => [i.id, i]));
  const order = []; const seen = {}; const temp = {};
  const visit = (it) => { if (seen[it.id]) return; if (temp[it.id]) return; temp[it.id] = true; (it.deps || []).forEach(d => byId[d] && visit(byId[d])); temp[it.id] = false; seen[it.id] = true; order.push(it); };
  [...items].sort((a, b) => (a.plannedStart || "").localeCompare(b.plannedStart || "")).forEach(visit);
  const f = {};
  order.forEach(it => {
    const ps = schParse(it.plannedStart), pe = schParse(it.plannedEnd) || ps;
    const dur = it.kind === "milestone" ? 1 : Math.max(1, schDiff(pe, ps) + 1);
    const preds = (it.deps || []).filter(d => f[d]);
    const predEnd = preds.length ? new Date(Math.max(...preds.map(d => f[d].end.getTime()))) : null;
    const driver = predEnd ? preds.find(d => f[d].end.getTime() === predEnd.getTime()) : null;
    const delay = delays[it.id] || 0;
    const asRaw = schParse(it.actualStart), ae = schParse(it.actualEnd);
    const as = (asRaw && (asRaw <= today || ae)) ? asRaw : null;   // an "actual" start in the future is inconsistent data: treat the item as not started
    let fs, fe, state, drivenByPred = false;
    if (ae) { fs = as || ps; fe = ae; state = "done"; }
    else if (as) {
      fs = as; state = "active";
      const elapsed = Math.max(1, schDiff(today, as) + 1), pr = Math.min(1, Math.max(0, (it.progress || 0) / 100));
      const total = Math.min(dur * 3, pr > 0 ? Math.max(elapsed, Math.ceil(elapsed / pr)) : Math.max(dur, elapsed));
      fe = schAdd(as, total - 1 + delay); if (fe < today) fe = today;
    } else {
      state = "pending"; fs = ps;
      if (predEnd && schAdd(predEnd, 1) > fs) { fs = schAdd(predEnd, 1); drivenByPred = true; }
      if (fs < today) fs = today;
      fe = it.kind === "milestone" ? schAdd(fs, delay) : schAdd(fs, dur - 1 + delay);
      if (it.kind === "milestone" && delay) fs = fe;
    }
    const own = state === "done" ? 1 : (typeof it.confidence === "number" ? it.confidence : 0.7);
    const eff = Math.min(own, ...preds.map(d => f[d].eff), 1);
    const be = schParse(it.baselineEnd) || pe, tg = schParse(it.target);
    // buffer: an explicit reserve after the forecast (fixed days, or a % of the baseline duration); never derived from the bar length or confidence
    const bs0 = schParse(it.baselineStart) || ps, baseDur = Math.max(1, schDiff(be, bs0) + 1);
    const bf = it.buffer && Number(it.buffer.value) > 0 ? it.buffer : null;
    const band = state === "done" || it.kind === "milestone" || !bf ? 0 : Math.max(0, Math.round(bf.mode === "pct" ? baseDur * Number(bf.value) / 100 : Number(bf.value)));
    f[it.id] = {
      start: fs, end: fe, dur: Math.max(1, schDiff(fe, fs) + 1), state, own, eff, band, plannedDur: dur,
      vsPlan: schDiff(fe, pe), vsBase: schDiff(fe, be), vsTarget: tg ? schDiff(fe, tg) : null,
      driver: drivenByPred ? driver : null, shifted: schDiff(fs, ps) !== 0,
    };
  });
  return f;
}
const schAtRisk = (it, r) => r.state !== "done" && ((r.vsTarget !== null && r.vsTarget > 0) || (r.vsBase - r.band) > 7 || r.eff < 0.5);
const schConfColor = (c) => c >= 0.7 ? "#0B6B53" : c >= 0.4 ? "#8A5300" : "#B42318";
const schRelations = (items) => {
  const succ = {}; items.forEach(i => (i.deps || []).forEach(d => { (succ[d] = succ[d] || []).push(i.id); }));
  const walk = (start, map) => { const out = new Set(); const st = [start]; while (st.length) { const x = st.pop(); (map[x] || []).forEach(y => { if (!out.has(y)) { out.add(y); st.push(y); } }); } return out; };
  const pred = Object.fromEntries(items.map(i => [i.id, (i.deps || []).slice()]));
  return { succ, pred, downstream: (id) => walk(id, succ), upstream: (id) => walk(id, pred) };
};

// ── Schedule screen ──
// planned dates after dragging a bar by d days (move = both ends, start/end = one edge, never crossing)
function schDragDates(it, mode, d) {
  const ps = schParse(it.plannedStart), pe = schParse(it.plannedEnd) || ps;
  if (!ps) return {};
  if (it.kind === "milestone" || mode === "move") return { plannedStart: schKey(schAdd(ps, d)), plannedEnd: schKey(schAdd(pe, d)) };
  if (mode === "start") { const ns = schAdd(ps, d); return { plannedStart: schKey(ns > pe ? pe : ns) }; }
  const ne = schAdd(pe, d); return { plannedEnd: schKey(ne < ps ? ps : ne) };
}
function ScheduleView({ project, onChange }) {
  const today = useMemo(() => schToday(project), [project.id, project.due, project.daysLeft, project.isSample]);
  const src = useMemo(() => schItemsOf(project), [project.schedule, project.tasks]);
  const [drag, setDrag] = useState(null);          // { id, mode:"move"|"start"|"end", d } while a bar is being dragged
  const dragInfo = useRef(null), justDragged = useRef(false), lastRange = useRef(null);
  const items = useMemo(() => {
    if (!drag || !drag.d) return src.items;
    return src.items.map(i => i.id === drag.id ? { ...i, ...schDragDates(i, drag.mode, drag.d) } : i);
  }, [src.items, drag]);
  const [selId, setSelId] = useState(null);
  const [zoom, setZoom] = useState("fit");
  const [cw, setCw] = useState(900);
  const [whatIf, setWhatIf] = useState(null);          // { id, days }
  const [confirmBase, setConfirmBase] = useState(false);
  const scrollRef = useRef(null), listRef = useRef(null);
  useEffect(() => { setSelId(null); setWhatIf(null); }, [project.id]);

  const rel = useMemo(() => schRelations(items), [items]);
  const base = useMemo(() => schCompute(items, today), [items, today]);
  const view = useMemo(() => whatIf && whatIf.days ? schCompute(items, today, { [whatIf.id]: whatIf.days }) : base, [items, today, whatIf, base]);

  const ROW_H = 52, ADDROW_H = 34, PH_H = 38, HEAD_H = 56, LIST_W = 300;

  // time range
  const rangeLive = useMemo(() => {
    const ds = [today];
    items.forEach(it => { [it.plannedStart, it.plannedEnd, it.baselineStart, it.baselineEnd, it.actualStart, it.actualEnd, it.target].forEach(s => { const d = schParse(s); if (d) ds.push(d); });
      const r = view[it.id]; if (r) { ds.push(r.start, schAdd(r.end, r.band)); } });
    const min = new Date(Math.min(...ds.map(d => d.getTime()))), max = new Date(Math.max(...ds.map(d => d.getTime())));
    return { start: new Date(min.getFullYear(), 0, 1), end: new Date(max.getFullYear() + 1, 0, 1) };
  }, [items, view, today]);
  const range = drag && lastRange.current ? lastRange.current : rangeLive; // keep the axis fixed while dragging
  if (!drag) lastRange.current = rangeLive;
  const totalDays = schDiff(range.end, range.start);
  const DAY_PX = zoom === "fit" ? Math.min(14, Math.max(1.6, (cw - 18) / totalDays)) : { week: 14, month: 6, quarter: 2.6 }[zoom];
  const chartW = totalDays * DAY_PX;
  const X = (d) => schDiff(d, range.start) * DAY_PX;

  // rows (phases in order of first appearance)
  const phases = useMemo(() => { const o = [...(project.schedule?.lanes || [])]; items.forEach(i => { if (!o.includes(i.phase || "Other")) o.push(i.phase || "Other"); }); return o; }, [items, project.schedule?.lanes]);
  const ordRef = useRef({}); // row order inside a phase follows start dates, but stays fixed while a bar is dragged
  if (!drag) { const m = {}; items.forEach(i => { m[i.id] = view[i.id]?.start?.getTime?.() || 0; }); ordRef.current = m; }
  const rows = useMemo(() => {
    const out = []; let y = 0;
    phases.forEach((ph, pi) => {
      out.push({ t: "phase", ph, pi, y, h: PH_H }); y += PH_H;
      items.filter(i => (i.phase || "Other") === ph).sort((a, b) => (ordRef.current[a.id] ?? 0) - (ordRef.current[b.id] ?? 0)).forEach(it => { out.push({ t: "item", it, pi, y, h: ROW_H }); y += ROW_H; });
      out.push({ t: "add", ph, pi, y, h: ADDROW_H }); y += ADDROW_H;
    });
    return { list: out, H: y };
  }, [items, phases, view, drag]);
  const rowOf = {}; rows.list.forEach(r => { if (r.t === "item") rowOf[r.it.id] = r; });

  // track the width of the timeline pane (Fit zoom rescales to it, including when the detail panel opens)
  useEffect(() => {
    const el = scrollRef.current; if (!el) return;
    setCw(el.clientWidth);
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => setCw(el.clientWidth)); ro.observe(el);
    return () => ro.disconnect();
  }, [items.length > 0]);
  // fixed zoom levels: show the start of the plan if today is early in it, otherwise centre on today
  useEffect(() => { const el = scrollRef.current; if (!el) return; el.scrollLeft = zoom === "fit" ? 0 : (X(today) < el.clientWidth * 0.6 ? 0 : Math.max(0, X(today) - el.clientWidth * 0.38)); }, [zoom, project.id]);
  // keep the selected item in view when the pane narrows or the selection changes
  useEffect(() => {
    const el = scrollRef.current, r = selId && view[selId]; if (!el || !r || zoom === "fit") return;
    const x = X(r.start); if (x < el.scrollLeft + 20 || x > el.scrollLeft + el.clientWidth - 160) el.scrollLeft = Math.max(0, x - el.clientWidth * 0.25);
  }, [selId, zoom]);
  const onScroll = (e) => { if (listRef.current) listRef.current.scrollTop = e.currentTarget.scrollTop; };

  const sel = selId ? items.find(i => i.id === selId) : null;
  const chain = useMemo(() => sel ? new Set([sel.id, ...rel.upstream(sel.id), ...rel.downstream(sel.id)]) : null, [sel, rel]);

  // header ticks
  const months = []; for (let d = new Date(range.start); d < range.end; d = new Date(d.getFullYear(), d.getMonth() + 1, 1)) months.push(new Date(d));
  const weeks = []; if (zoom !== "quarter") { let d = new Date(range.start); d = schAdd(d, (8 - d.getDay()) % 7); for (; d < range.end; d = schAdd(d, 7)) weeks.push(new Date(d)); }

  // summary
  const live = items.map(i => ({ it: i, r: view[i.id] })).filter(x => x.r);
  const finish = live.length ? new Date(Math.max(...live.map(x => x.r.end.getTime()))) : null;
  const tgtDates = items.map(i => schParse(i.target)).filter(Boolean); const projTarget = schParse(project.due) || (tgtDates.length ? new Date(Math.max(...tgtDates.map(d => d.getTime()))) : null);
  const vsTarget = finish && projTarget ? schDiff(finish, projTarget) : null;
  const baseFinish = items.length ? new Date(Math.max(...items.map(i => (schParse(i.baselineEnd) || schParse(i.plannedEnd) || today).getTime()))) : null;
  const vsBaseline = finish && baseFinish ? schDiff(finish, baseFinish) : null;
  const atRisk = live.filter(x => schAtRisk(x.it, x.r)).length;
  const openItems = live.filter(x => x.r.state !== "done");
  const avgConf = openItems.length ? openItems.reduce((a, x) => a + x.r.eff, 0) / openItems.length : 1;

  // edits (materialise derived items on first edit)
  const commit = (next, lanesArg) => onChange({ items: next, lanes: lanesArg || phases, baselineSetAt: project.schedule?.baselineSetAt || null });
  // swim lanes: add a new one at the bottom, remove an empty one
  const [addingLane, setAddingLane] = useState(false), [laneName, setLaneName] = useState("");
  const ADD_H = 56, totalH = rows.H + ADD_H;
  const addLane = () => {
    const nm = laneName.trim().slice(0, 28);
    if (!nm || phases.some(p => p.toLowerCase() === nm.toLowerCase())) { setAddingLane(false); setLaneName(""); return; }
    commit(src.items, [...phases, nm]); setAddingLane(false); setLaneName("");
  };
  const removeLane = (ph) => { if (src.items.some(i => (i.phase || "Other") === ph)) return; commit(src.items, phases.filter(p => p !== ph)); };
  // drag & drop of bars: move the whole bar, or pull its left / right edge
  const EDGE = 8;
  const hitMode = (e, barL, barW, isMs) => {
    const el = e.currentTarget, rect = el.getBoundingClientRect(), s = el.offsetWidth ? rect.width / el.offsetWidth : 1;
    const lx = (e.clientX - rect.left) / (s || 1);
    if (isMs) return "move";
    if (barW >= EDGE * 3) { if (lx >= barL - 2 && lx <= barL + EDGE) return "start"; if (lx >= barL + barW - EDGE && lx <= barL + barW + 2) return "end"; }
    return "move";
  };
  const dragStart = (e, it, mode, locked, row) => {
    if (e.button !== 0 || locked) return;
    const el = e.currentTarget, rect = el.getBoundingClientRect(), s = el.offsetWidth ? rect.width / el.offsetWidth : 1;
    const bands = rows.list.filter(r => r.t === "phase").map((r, i, arr) => ({ ph: r.ph, y0: r.y, y1: i + 1 < arr.length ? arr[i + 1].y : rows.H }));
    dragInfo.current = { id: it.id, mode, x0: e.clientX, y0: e.clientY, s: s || 1, moved: false, d: 0, ph: null, ph0: it.phase || "Other", yBase: row.y + row.h / 2, bands, el, pid: e.pointerId };
    try { el.setPointerCapture(e.pointerId); } catch {}
  };
  const dragMove = (e) => {
    const di = dragInfo.current; if (!di) return;
    const dxs = e.clientX - di.x0, dys = e.clientY - di.y0;
    if (!di.moved && Math.hypot(dxs, dys) < 4) return;
    di.moved = true;
    const d = Math.round(dxs / di.s / DAY_PX);
    let ph = null, dy = 0;
    if (di.mode === "move") {
      dy = dys / di.s;
      const yy = di.yBase + dy, band = di.bands.find(bd => yy >= bd.y0 && yy < bd.y1) || (yy < 0 ? di.bands[0] : di.bands[di.bands.length - 1]);
      ph = band && band.ph !== di.ph0 ? band.ph : null;
    }
    if (d !== di.d || ph !== di.ph || !drag || Math.abs((drag.dy || 0) - dy) >= 1) { di.d = d; di.ph = ph; setDrag({ id: di.id, mode: di.mode, d, dy, ph }); }
  };
  const dragEnd = (e, cancel) => {
    const di = dragInfo.current; if (!di) return;
    dragInfo.current = null;
    try { di.el.releasePointerCapture(di.pid); } catch {}
    if (di.moved) {
      justDragged.current = true; setTimeout(() => { justDragged.current = false; }, 0);
      if (!cancel && (di.d || di.ph)) { commit(src.items.map(i => i.id === di.id ? { ...i, ...schDragDates(i, di.mode, di.d), ...(di.ph ? { phase: di.ph } : {}) } : i)); setSelId(di.id); }
    }
    setDrag(null);
  };

  const patch = (id, ch) => commit(items.map(i => i.id === id ? { ...i, ...ch } : i));
  const setBaseline = () => { commit(items.map(i => ({ ...i, baselineStart: i.plannedStart, baselineEnd: i.plannedEnd }))); setConfirmBase(false); };
  const deleteItem = (id) => { setWhatIf(null); setSelId(null); commit(src.items.filter(i => i.id !== id).map(i => (i.deps || []).includes(id) ? { ...i, deps: i.deps.filter(d => d !== id) } : i)); };
  const addItem = (lane) => {
    const id = `s${Date.now().toString(36)}`; const ph = (typeof lane === "string" && lane) || sel?.phase || phases[phases.length - 1] || "Plan";
    const ni = { id, name: "New item", kind: "task", phase: ph, owner: project.owner || "", plannedStart: schKey(today), plannedEnd: schKey(schAdd(today, 13)), baselineStart: schKey(today), baselineEnd: schKey(schAdd(today, 13)), actualStart: "", actualEnd: "", target: "", progress: 0, confidence: 0.7, deps: sel ? [sel.id] : [] };
    commit([...items, ni]); setSelId(id);
  };

  const stateChip = (it, r) => {
    if (r.state === "done") return { t: "Done", bg: "#EEF1F6", fg: NX.weak };
    if (schAtRisk(it, r)) return { t: r.vsTarget > 0 ? "Past target" : "At risk", bg: "#F6EDEB", fg: "#9A3B2E" };
    if (r.state === "active") return { t: "In progress", bg: "#EEF1F6", fg: NX.sub };
    return { t: "Planned", bg: "#EEF1F6", fg: NX.weak };
  };

  if (!items.length) {
    return (
      <div style={{ flex: 1, display: "flex", alignItems: "center", justifyContent: "center", padding: 40 }}>
        <div style={{ maxWidth: 460, textAlign: "center" }}>
          <div style={{ fontSize: 20, fontWeight: 700, marginBottom: 8 }}>No timeline yet</div>
          <p style={{ fontSize: 14.5, lineHeight: 1.7, color: NX.sub, marginBottom: 18 }}>Drop a plan (CSV, Word or text) on Top and Metis AI will extract dates and dependencies, or start by adding the first item.</p>
          <button type="button" onClick={addItem} style={{ padding: "10px 20px", borderRadius: 999, border: "none", background: NX.accent, color: "#fff", fontSize: 14, fontWeight: 600, cursor: "pointer", fontFamily: "inherit" }}>+ Add item</button>
        </div>
      </div>
    );
  }

  const segBtn = (k, label) => (
    <button key={k} type="button" onClick={() => setZoom(k)} aria-pressed={zoom === k}
      style={{ padding: "6px 14px", border: "none", borderRadius: 999, background: zoom === k ? "#fff" : "transparent", boxShadow: zoom === k ? "0 1px 3px rgba(13,21,48,0.14)" : "none", color: zoom === k ? NX.text : NX.sub, fontSize: 12.5, fontWeight: 600, cursor: "pointer", fontFamily: "inherit" }}>{label}</button>
  );
  const kpi = (label, value, sub, tone) => (
    <div style={{ display: "flex", flexDirection: "column", gap: 2, padding: "0 20px", borderRight: `1px solid ${NX.line}`, minWidth: 0 }}>
      <span style={{ fontSize: 11, fontWeight: 600, color: NX.weak, letterSpacing: "0.06em", textTransform: "uppercase" }}>{label}</span>
      <span style={{ fontSize: 17, fontWeight: 700, color: tone || NX.text, whiteSpace: "nowrap" }}>{value}</span>
      <span style={{ fontSize: 12, color: NX.sub, whiteSpace: "nowrap" }}>{sub}</span>
    </div>
  );
  const todayX = X(today);

  return (
    <div style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column" }}>
      {/* toolbar */}
      <div style={{ flex: "0 0 auto", display: "flex", alignItems: "center", gap: 12, padding: "14px 20px", borderBottom: `1px solid ${NX.line}`, flexWrap: "wrap" }}>
        <div style={{ display: "flex", alignItems: "stretch", marginLeft: -20 }}>
          {kpi("Forecast finish", schFmt(finish, true), vsTarget === null ? "no target set" : vsTarget > 0 ? `${vsTarget}d after target` : vsTarget < 0 ? `${-vsTarget}d before target` : "on target", NX.text)}
          {kpi("Vs baseline", vsBaseline === null ? "—" : schSigned(vsBaseline), baseFinish ? `baseline ${schFmt(baseFinish)}` : "", NX.text)}
          {kpi("Items at risk", `${atRisk} / ${items.length}`, "over buffer, past target or low confidence", NX.text)}
          {kpi("Avg confidence", `${Math.round(avgConf * 100)}%`, "open items, after dependencies", NX.text)}
        </div>
        <div style={{ flex: 1 }} />
        {whatIf && whatIf.days ? (
          <span style={{ display: "inline-flex", alignItems: "center", gap: 8, padding: "6px 12px", borderRadius: 999, background: "#FFF1D6", color: "#8A5300", fontSize: 12.5, fontWeight: 600 }}>
            What-if preview · {items.find(i => i.id === whatIf.id)?.name} {schSigned(whatIf.days)}
            <button type="button" onClick={() => setWhatIf(null)} style={{ border: "none", background: "none", color: "#8A5300", cursor: "pointer", fontSize: 12.5, fontWeight: 700, fontFamily: "inherit", textDecoration: "underline" }}>Reset</button>
          </span>
        ) : null}
        <div style={{ display: "flex", gap: 2, padding: 3, borderRadius: 999, background: "#EEF1F6" }}>{segBtn("fit", "Fit")}{segBtn("week", "Week")}{segBtn("month", "Month")}{segBtn("quarter", "Quarter")}</div>
        {confirmBase ? (
          <span style={{ display: "inline-flex", alignItems: "center", gap: 8, fontSize: 12.5, color: NX.sub }}>Freeze current plan as baseline?
            <button type="button" onClick={setBaseline} style={{ padding: "6px 12px", borderRadius: 999, border: "none", background: NX.accent, color: "#fff", fontSize: 12.5, fontWeight: 600, cursor: "pointer", fontFamily: "inherit" }}>Confirm</button>
            <button type="button" onClick={() => setConfirmBase(false)} style={{ padding: "6px 12px", borderRadius: 999, border: `1px solid ${NX.line}`, background: "#fff", color: NX.sub, fontSize: 12.5, fontWeight: 600, cursor: "pointer", fontFamily: "inherit" }}>Cancel</button>
          </span>
        ) : (
          <button type="button" onClick={() => setConfirmBase(true)} style={{ padding: "7px 14px", borderRadius: 999, border: `1px solid #D9E0EC`, background: "#fff", color: NX.text, fontSize: 12.5, fontWeight: 600, cursor: "pointer", fontFamily: "inherit" }}>Set baseline</button>
        )}
        <button type="button" onClick={addItem} style={{ padding: "7px 14px", borderRadius: 999, border: "none", background: NX.accent, color: "#fff", fontSize: 12.5, fontWeight: 600, cursor: "pointer", fontFamily: "inherit" }}>+ Item</button>
      </div>
      {src.derived && (
        <div style={{ flex: "0 0 auto", padding: "7px 20px", background: "#F5F8FC", borderBottom: `1px solid ${NX.line}`, fontSize: 12.5, color: NX.sub }}>Built from the task list (dependencies inferred from dates, baseline = current plan). Edit any item to refine; the first edit saves a timeline for this project.</div>
      )}

      {/* body */}
      <div style={{ flex: 1, minHeight: 0, display: "flex" }}>
        <div style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column" }}>
          {/* legend */}
          <div style={{ flex: "0 0 auto", display: "flex", alignItems: "center", gap: 18, padding: "9px 20px", fontSize: 12, color: NX.sub, borderBottom: `1px solid ${NX.line}`, flexWrap: "wrap" }}>
            <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}><span style={{ width: 22, height: 10, borderRadius: 5, background: CAT_NEW.Process }} />Actual / progress</span>
            <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}><span style={{ width: 22, height: 10, borderRadius: 5, background: `${CAT_NEW.Process}40`, border: `1px solid ${CAT_NEW.Process}` }} />Forecast</span>
            <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}><span style={{ width: 22, height: 10, borderRadius: 5, border: `1.5px dashed ${NX.ring}` }} />Current plan (when shifted)</span>
            <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}><span style={{ width: 22, height: 4, borderRadius: 2, background: "#B8C3D8" }} />Baseline</span>
            <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}><span style={{ width: 22, height: 10, borderRadius: "0 4px 4px 0", border: `1px dashed ${CAT_NEW.Process}99`, background: `repeating-linear-gradient(135deg, ${CAT_NEW.Process}38 0 3px, transparent 3px 7px)` }} />Buffer (reserved margin)</span>
            <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}><span style={{ width: 9, height: 9, transform: "rotate(45deg)", background: NX.text }} />Target date</span>
          </div>
          <div style={{ flex: 1, minHeight: 0, display: "flex" }}>
            {/* left list */}
            <div style={{ flex: `0 0 ${LIST_W}px`, display: "flex", flexDirection: "column", borderRight: `1px solid ${NX.line}`, background: "#fff", zIndex: 2 }}>
              <div style={{ flex: `0 0 ${HEAD_H}px`, display: "flex", alignItems: "flex-end", padding: "0 16px 10px", fontSize: 11, fontWeight: 600, color: NX.weak, letterSpacing: "0.06em", borderBottom: `1px solid ${NX.line}` }}>ITEM · OWNER</div>
              <div ref={listRef} style={{ flex: 1, overflow: "hidden", position: "relative" }}>
                <div style={{ position: "relative", height: totalH }}>
                  {rows.list.map((r, i) => r.t === "phase" ? (
                    <div key={`p${i}`} style={{ position: "absolute", left: 0, right: 0, top: r.y, height: r.h, display: "flex", alignItems: "center", gap: 8, padding: "0 16px", background: "#EDF1F8", borderBottom: `1px solid ${NX.line}` }}>
                      <span style={{ width: 10, height: 10, borderRadius: "50%", background: schPhaseColor(r.ph, r.pi) }} />
                      <span style={{ fontSize: 13.5, fontWeight: 700 }}>{r.ph}</span>
                      <span style={{ fontSize: 12, color: NX.weak }}>{items.filter(x => (x.phase || "Other") === r.ph).length}</span>
                      {!items.some(x => (x.phase || "Other") === r.ph) && (
                        <>
                          <span style={{ fontSize: 11.5, color: NX.weak, marginLeft: 4 }}>Drag items here</span>
                          <button type="button" aria-label={`Remove lane ${r.ph}`} title="Remove empty lane" onClick={() => removeLane(r.ph)} style={{ marginLeft: "auto", border: "none", background: "transparent", color: NX.weak, fontSize: 16, lineHeight: 1, cursor: "pointer", padding: "2px 4px" }}>×</button>
                        </>
                      )}
                    </div>
                  ) : r.t === "add" ? (
                    <button key={`a${i}`} type="button" onClick={() => addItem(r.ph)} aria-label={`Add item to ${r.ph}`}
                      style={{ position: "absolute", left: 0, right: 0, top: r.y, height: r.h, display: "flex", alignItems: "center", padding: "0 16px 0 32px", background: "#fff", border: "none", borderBottom: `1px solid ${NX.line}`, color: NX.weak, fontSize: 12.5, fontWeight: 600, cursor: "pointer", fontFamily: "inherit", textAlign: "left" }}>+ Add item</button>
                  ) : (() => {
                    const x = view[r.it.id], ch = stateChip(r.it, x), on = selId === r.it.id, dim = chain && !chain.has(r.it.id);
                    return (
                      <button key={r.it.id} type="button" onClick={() => setSelId(on ? null : r.it.id)}
                        style={{ position: "absolute", left: 0, right: 0, top: r.y, height: r.h, display: "flex", alignItems: "center", gap: 10, padding: "0 16px 0 32px", textAlign: "left", background: on ? "#EEF3FF" : "#fff", border: "none", borderBottom: `1px solid ${NX.line}`, cursor: "pointer", fontFamily: "inherit", opacity: dim ? 0.4 : 1 }}>
                        <div style={{ flex: 1, minWidth: 0 }}>
                          <div style={{ fontSize: 13.5, fontWeight: 500, color: NX.text, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{r.it.name}</div>
                          <div style={{ display: "flex", alignItems: "center", gap: 6, marginTop: 3 }}>
                            <span style={{ padding: "1px 8px", borderRadius: 999, background: ch.bg, color: ch.fg, fontSize: 11, fontWeight: 600 }}>{ch.t}</span>
                            <span style={{ fontSize: 11.5, color: NX.weak, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{r.it.owner}</span>
                          </div>
                        </div>
                        <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", gap: 2, flex: "none" }}>
                          <span style={{ fontSize: 12.5, fontWeight: 700, color: x.state === "done" ? NX.weak : x.eff < 0.4 ? "#9A3B2E" : NX.sub }}>{x.state === "done" ? "✓" : `${Math.round(x.eff * 100)}%`}</span>
                          <span style={{ fontSize: 11.5, fontWeight: 600, color: (x.vsBase - x.band) > 0 ? "#9A3B2E" : NX.weak }}>{schSigned(x.vsBase)}</span>
                        </div>
                      </button>
                    );
                  })())}
                  <div style={{ position: "absolute", left: 0, right: 0, top: rows.H, height: ADD_H, display: "flex", alignItems: "center", padding: "0 16px" }}>
                    {addingLane ? (
                      <form onSubmit={(e) => { e.preventDefault(); addLane(); }} style={{ display: "flex", gap: 6, width: "100%" }}>
                        <input autoFocus value={laneName} onChange={(e) => setLaneName(e.target.value)} onKeyDown={(e) => { if (e.key === "Escape") { setAddingLane(false); setLaneName(""); } }} placeholder="Lane name" maxLength={28}
                          style={{ flex: 1, minWidth: 0, padding: "8px 12px", border: `1px solid ${NX.accent}`, borderRadius: 999, fontSize: 13, fontFamily: FONT, color: NX.text, outline: "none", background: "#fff" }} />
                        <button type="submit" style={{ padding: "8px 14px", borderRadius: 999, border: "none", background: NX.accent, color: "#fff", fontSize: 13, fontWeight: 600, cursor: "pointer", fontFamily: FONT }}>Add</button>
                      </form>
                    ) : (
                      <button type="button" onClick={() => setAddingLane(true)} style={{ display: "inline-flex", alignItems: "center", gap: 6, padding: "8px 16px", borderRadius: 999, border: `1.5px dashed ${NX.ring}`, background: "transparent", color: NX.sub, fontSize: 13, fontWeight: 600, cursor: "pointer", fontFamily: FONT }}>+ Add lane</button>
                    )}
                  </div>
                </div>
              </div>
            </div>

            {/* timeline */}
            <div ref={scrollRef} onScroll={onScroll} style={{ flex: 1, minWidth: 0, overflow: "auto", position: "relative", background: "#fff" }}>
              <div style={{ position: "relative", width: chartW, height: HEAD_H + totalH }}>
                {/* header */}
                <div style={{ position: "sticky", top: 0, zIndex: 4, height: HEAD_H, width: chartW, background: "#fff", borderBottom: `1px solid ${NX.line}` }}>
                  {months.map((m, i) => (
                    <div key={i} style={{ position: "absolute", left: X(m), top: 0, height: HEAD_H, paddingLeft: 8, borderLeft: `1px solid ${NX.line}`, fontSize: 12, fontWeight: 600, color: NX.sub, paddingTop: 8, whiteSpace: "nowrap" }}>{SCH_MON[m.getMonth()]}{m.getMonth() === 0 || i === 0 ? ` ${m.getFullYear()}` : ""}</div>
                  ))}
                  {weeks.map((w, i) => (
                    <div key={i} style={{ position: "absolute", left: X(w) - 12, top: 30, width: 24, textAlign: "center", fontSize: 11, color: NX.weak }}>{w.getDate()}</div>
                  ))}
                  <div style={{ position: "absolute", left: todayX - 16, top: 28, width: 32, height: 24, borderRadius: 999, background: NX.accent, color: "#fff", fontSize: 11.5, fontWeight: 700, display: "flex", alignItems: "center", justifyContent: "center", zIndex: 5 }}>{today.getDate()}</div>
                </div>
                {/* body */}
                <div style={{ position: "absolute", left: 0, top: HEAD_H, width: chartW, height: totalH }}>
                  {months.map((m, i) => <div key={i} style={{ position: "absolute", left: X(m), top: 0, bottom: 0, width: 1, background: "#EDF1F6" }} />)}
                  {weeks.length > 0 && zoom === "week" && weeks.map((w, i) => <div key={i} style={{ position: "absolute", left: X(w), top: 0, bottom: 0, width: 1, background: "#F5F7FB" }} />)}
                  {rows.list.map((r, i) => <div key={i} style={{ position: "absolute", left: 0, right: 0, top: r.y, height: r.h, background: r.t === "phase" ? "#F5F8FC" : "transparent", borderBottom: `1px solid ${NX.line}` }} />)}
                  <div style={{ position: "absolute", left: todayX, top: 0, bottom: 0, width: 2, background: NX.accent, opacity: 0.7, zIndex: 2 }} />

                  {/* dependency arrows */}
                  <svg width={chartW} height={rows.H} style={{ position: "absolute", left: 0, top: 0, zIndex: 3, pointerEvents: "none" }} aria-hidden="true">
                    <defs>
                      <marker id="sch-ar" markerWidth="7" markerHeight="7" refX="5" refY="3.5" orient="auto"><path d="M0 0L6 3.5L0 7z" fill="#9AA6BF" /></marker>
                      <marker id="sch-ar-on" markerWidth="7" markerHeight="7" refX="5" refY="3.5" orient="auto"><path d="M0 0L6 3.5L0 7z" fill={NX.accent} /></marker>
                    </defs>
                    {items.flatMap(it => (it.deps || []).map(d => {
                      const a = view[d], b = view[it.id], ra = rowOf[d], rb = rowOf[it.id]; if (!a || !b || !ra || !rb) return null;
                      const x1 = X(schAdd(a.end, 1)), y1 = ra.y + ra.h / 2 - 5, x2 = X(b.start), y2 = rb.y + rb.h / 2 - 5;
                      const on = chain && chain.has(it.id) && chain.has(d), dim = chain && !on;
                      const xm = Math.max(x1 + 7, Math.min(x2 - 9, x1 + 7));
                      const dpath = x2 >= x1 + 14 ? `M${x1} ${y1} H${xm} V${y2} H${x2 - 1}` : `M${x1} ${y1} H${x1 + 7} V${(y1 + y2) / 2} H${x2 - 9} V${y2} H${x2 - 1}`;
                      return <path key={`${d}>${it.id}`} d={dpath} fill="none" stroke={on ? NX.accent : "#9AA6BF"} strokeWidth={on ? 1.8 : 1.2} opacity={dim ? 0.18 : 1} markerEnd={`url(#${on ? "sch-ar-on" : "sch-ar"})`} />;
                    }))}
                  </svg>

                  {/* drop lane highlight while dragging a bar into another swim lane */}
                  {drag && drag.ph && (() => {
                    const bands = rows.list.filter(r => r.t === "phase"), bi = bands.findIndex(r => r.ph === drag.ph); if (bi < 0) return null;
                    const y0 = bands[bi].y, y1 = bi + 1 < bands.length ? bands[bi + 1].y : rows.H, col = schPhaseColor(drag.ph, bands[bi].pi);
                    return <div style={{ position: "absolute", left: 0, top: y0, width: chartW, height: y1 - y0, background: `${col}22`, border: `1.5px dashed ${col}`, boxSizing: "border-box", pointerEvents: "none", zIndex: 2 }} />;
                  })()}
                  {/* bars */}
                  {rows.list.map((r, i) => {
                    if (r.t !== "item") return null;
                    const it = r.it, x = view[it.id], col = schPhaseColor(it.phase || "Other", r.pi), ink = schInk(col);
                    const dim = chain && !chain.has(it.id), on = selId === it.id;
                    const ps = schParse(it.plannedStart), pe = schParse(it.plannedEnd) || ps;
                    const bs = schParse(it.baselineStart), be = schParse(it.baselineEnd), tg = schParse(it.target);
                    const isMs = it.kind === "milestone";
                    const barY = r.y + 9, barH = 24;
                    const bx = X(x.start), bw = Math.max(isMs ? 0 : 8, (schDiff(x.end, x.start) + 1) * DAY_PX);
                    const planShown = !isMs && (x.shifted || x.vsPlan !== 0) && x.state !== "done";
                    const px = ps ? X(ps) : 0, pw = ps ? Math.max(8, (schDiff(pe, ps) + 1) * DAY_PX) : 0;
                    const prog = x.state === "done" ? 1 : Math.min(1, Math.max(0, (it.progress || 0) / 100));
                    const as = schParse(it.actualStart);
                    const solidW = x.state === "done" ? bw : x.state === "active" ? bw * prog : 0;
                    const late = x.vsBase > 0 && x.state !== "done";
                    const fits = textWidth(it.name, 12) + 16 < bw;
                    const tailCol = (x.vsTarget !== null && x.vsTarget > 0) || late ? CAT_NEW.Issue : col;
                    return (
                      <div key={it.id} style={{ position: "absolute", left: 0, top: 0, width: chartW, height: 0, opacity: dim ? 0.3 : 1, zIndex: drag && drag.id === it.id ? 12 : on ? 4 : 3, transform: drag && drag.id === it.id && drag.dy ? `translateY(${drag.dy}px)` : undefined, transition: "none" }}>
                        {/* baseline */}
                        {bs && be && <div title={`Baseline ${schFmt(bs)} – ${schFmt(be)}`} style={{ position: "absolute", left: X(bs), top: r.y + 41, width: Math.max(4, (schDiff(be, bs) + 1) * DAY_PX), height: 4, borderRadius: 2, background: "#B8C3D8" }} />}
                        {/* current plan ghost when forecast moved */}
                        {planShown && <div style={{ position: "absolute", left: px, top: barY, width: pw, height: barH, borderRadius: 8, border: `1.5px dashed ${NX.ring}`, background: "transparent" }} />}
                        {isMs ? (
                          <div title={it.name} style={{ position: "absolute", left: X(x.start) + DAY_PX / 2 - 11, top: barY + 1, width: 22, height: 22, transform: "rotate(45deg) scale(0.78)", borderRadius: 4, background: x.state === "done" ? col : `${col}`, border: `2px solid ${late ? "#B42318" : NX.text}`, boxSizing: "border-box" }} />
                        ) : (
                          <>
                            {/* buffer: reserved margin after the forecast (quiet hatch, never louder than the bar) */}
                            {x.band > 0 && <div title={`Buffer ${x.band}d${it.buffer?.mode === "pct" ? ` (${it.buffer.value}% of baseline duration)` : ""} · used ${Math.max(0, Math.min(x.band, x.vsBase))}d`} style={{ position: "absolute", left: bx + bw, top: barY + 4, width: x.band * DAY_PX, height: barH - 8, borderRadius: "0 6px 6px 0", background: `repeating-linear-gradient(135deg, ${col}38 0 3px, transparent 3px 7px)`, borderTop: `1px dashed ${col}99`, borderBottom: `1px dashed ${col}99`, borderRight: `1px dashed ${col}99`, boxSizing: "border-box" }} />}
                            {/* forecast bar */}
                            <div style={{ position: "absolute", left: bx, top: barY, width: bw, height: barH, borderRadius: 8, background: `${col}40`, border: `1.5px solid ${col}`, boxSizing: "border-box", overflow: "hidden", boxShadow: on ? `0 0 0 3px ${NX.accent}33` : "none" }}>
                              <div style={{ position: "absolute", left: 0, top: 0, bottom: 0, width: solidW, background: col }} />
                              {fits && <span style={{ position: "relative", display: "block", padding: "0 8px", lineHeight: "21px", fontSize: 12, fontWeight: 600, color: x.state === "done" ? ink : NX.text, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{it.name}</span>}
                            </div>
                            {/* actual start tick */}
                            {as && ps && schDiff(as, ps) !== 0 && x.state !== "done" && <div title={`Actual start ${schFmt(as)}`} style={{ position: "absolute", left: X(as) - 1, top: barY - 3, width: 2, height: barH + 6, background: NX.text, borderRadius: 1 }} />}
                          </>
                        )}
                        {/* slip label: quiet grey; red text only when the slip exceeds the buffer */}
                        {x.state !== "done" && x.vsBase !== 0 && (() => {
                          const net = x.vsBase - x.band, inBuf = x.vsBase > 0 && net <= 0;
                          const txt = x.vsBase < 0 ? schSigned(x.vsBase) : inBuf ? `${schSigned(x.vsBase)} · in buffer` : x.band > 0 ? `${schSigned(net)} over buffer` : schSigned(x.vsBase);
                          return <div style={{ position: "absolute", left: (isMs ? X(x.start) + DAY_PX + 14 : bx + bw + x.band * DAY_PX + 6), top: barY + 4, fontSize: 11.5, fontWeight: net > 0 ? 600 : 500, color: net > 0 ? "#9A3B2E" : NX.weak, whiteSpace: "nowrap" }}>{txt}</div>;
                        })()}
                        {/* target */}
                        {tg && <div title={`Target ${schFmt(tg, true)}`} style={{ position: "absolute", left: X(tg) + DAY_PX / 2 - 6, top: r.y + 38, width: 12, height: 12, transform: "rotate(45deg)", background: NX.text, border: "2px solid #fff", boxSizing: "border-box" }} />}
                        {/* drag preview label */}
                        {drag && drag.id === it.id && (drag.d !== 0 || drag.ph) && (
                          <div style={{ position: "absolute", left: Math.max(0, bx), top: barY - 24, zIndex: 20, padding: "3px 10px", borderRadius: 999, background: NX.text, color: "#fff", fontSize: 11.5, fontWeight: 600, whiteSpace: "nowrap", pointerEvents: "none" }}>
                            {schFmt(x.start)}{isMs ? "" : ` – ${schFmt(x.end)}`} · {schSigned(drag.d)}{drag.ph ? ` · → ${drag.ph}` : ""}
                          </div>
                        )}
                        {/* hit area: click = select, drag = move, drag an edge = resize */}
                        {(() => {
                          const hitL = Math.min(bx, px || bx) - 4, locked = x.state === "done", hw = Math.max(bw, 24) + 8;
                          const isDragging = drag && drag.id === it.id;
                          return (
                            <button type="button" aria-label={it.name} title={locked ? undefined : "Drag to reschedule or move to another lane · drag an edge to resize"}
                              onClick={() => { if (justDragged.current) return; setSelId(on ? null : it.id); }}
                              onPointerDown={(e) => dragStart(e, it, hitMode(e, bx - hitL, bw, isMs), locked, r)}
                              onPointerMove={(e) => { if (dragInfo.current) dragMove(e); else if (!locked) e.currentTarget.style.cursor = hitMode(e, bx - hitL, bw, isMs) === "move" ? "grab" : "ew-resize"; }}
                              onPointerUp={(e) => dragEnd(e, false)} onPointerCancel={(e) => dragEnd(e, true)}
                              style={{ position: "absolute", left: hitL, top: r.y + 2, width: hw, height: r.h - 6, background: "transparent", border: "none", padding: 0, touchAction: "none", userSelect: "none", cursor: locked ? "pointer" : isDragging ? (drag.mode === "move" ? "grabbing" : "ew-resize") : "grab" }} />
                          );
                        })()}
                      </div>
                    );
                  })}
                </div>
              </div>
            </div>
          </div>
        </div>

        {/* detail panel */}
        {sel && <ScheduleDetail key={sel.id} item={sel} items={items} rel={rel} base={base} view={view} today={today} whatIf={whatIf} setWhatIf={setWhatIf} onPatch={(ch) => patch(sel.id, ch)} onDelete={() => deleteItem(sel.id)} onClose={() => setSelId(null)} onSelect={setSelId} projectDue={projectTargetStr(project)} />}
      </div>
    </div>
  );
}
const projectTargetStr = (p) => p.due || "";

function ScheduleDetail({ item, items, rel, base, view, today, whatIf, setWhatIf, onPatch, onClose, onSelect, onDelete }) {
  const r = view[item.id], r0 = base[item.id];
  const downstream = [...rel.downstream(item.id)];
  const upstream = [...rel.upstream(item.id)];
  const byId = Object.fromEntries(items.map(i => [i.id, i]));
  const wi = whatIf && whatIf.id === item.id ? whatIf.days : 0;
  const [impactDays, setImpactDays] = useState(7);
  const inp = { width: "100%", padding: "7px 9px", border: `1px solid ${NX.line}`, borderRadius: 9, fontSize: 12.5, color: NX.text, background: "#F5F8FC", outline: "none", fontFamily: "inherit" };
  const cap = { fontSize: 11, fontWeight: 600, color: NX.weak, letterSpacing: "0.06em", textTransform: "uppercase" };
  const sect = { padding: "14px 18px", borderBottom: `1px solid ${NX.line}`, display: "flex", flexDirection: "column", gap: 10 };
  const field = (label, key, type = "date") => (
    <label style={{ display: "flex", flexDirection: "column", gap: 4, minWidth: 0 }}>
      <span style={{ fontSize: 11.5, color: NX.sub, fontWeight: 500 }}>{label}</span>
      <input type={type} value={item[key] || ""} onChange={e => onPatch({ [key]: e.target.value })} style={inp} />
    </label>
  );
  // impact of a hypothetical delay on this item (diff vs the live forecast)
  const impact = useMemo(() => {
    const alt = schCompute(items, today, { [item.id]: impactDays });
    return [item.id, ...downstream].map(id => ({ id, d: schDiff(alt[id].end, base[id].end), end: alt[id].end, tg: schParse(byId[id].target), vs: byId[id].target ? schDiff(alt[id].end, schParse(byId[id].target)) : null })).filter(x => x.d !== 0);
  }, [items, today, item.id, impactDays, base]);
  const cand = items.filter(i => i.id !== item.id && !rel.downstream(item.id).has(i.id));
  const toggleDep = (id) => onPatch({ deps: (item.deps || []).includes(id) ? item.deps.filter(x => x !== id) : [...(item.deps || []), id] });
  const cause = r.driver ? byId[r.driver] : null;
  const ch = r.vsBase;

  return (
    <aside aria-label="Item detail" style={{ flex: "0 0 348px", overflow: "auto", borderLeft: `1px solid ${NX.line}`, background: "#fff" }}>
      <div style={{ ...sect, gap: 6 }}>
        <div style={{ display: "flex", alignItems: "flex-start", gap: 8 }}>
          <input value={item.name} onChange={e => onPatch({ name: e.target.value })} aria-label="Item name" style={{ flex: 1, minWidth: 0, border: "none", outline: "none", fontSize: 17, fontWeight: 700, color: NX.text, fontFamily: "inherit", background: "transparent", padding: 0 }} />
          <button type="button" onClick={onClose} aria-label="Close detail" style={{ border: "none", background: "none", fontSize: 20, lineHeight: 1, color: NX.weak, cursor: "pointer" }}>×</button>
        </div>
        <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
          <span style={{ padding: "2px 10px", borderRadius: 999, background: "#EEF1F6", fontSize: 12, fontWeight: 600, color: NX.sub }}>{item.phase || "Other"}</span>
          <span style={{ fontSize: 12.5, color: NX.sub }}>{item.owner || "No owner"}</span>
          <span style={{ flex: 1 }} />
          <button type="button" onClick={onDelete} aria-label="Delete item" style={{ border: "none", background: "none", color: "#9A3B2E", fontSize: 12.5, fontWeight: 600, cursor: "pointer", fontFamily: "inherit", padding: "2px 4px" }}>Delete</button>
        </div>
      </div>

      {/* cause → effect */}
      <div style={sect}>
        <span style={cap}>Cause → effect</span>
        <div style={{ fontSize: 13, lineHeight: 1.65, color: NX.text }}>
          {cause ? <>Start is held back by <button type="button" onClick={() => onSelect(cause.id)} style={{ border: "none", background: "none", padding: 0, color: NX.accent, fontWeight: 600, cursor: "pointer", fontFamily: "inherit", fontSize: 13 }}>{cause.name}</button>, which now finishes {schFmt(view[cause.id].end)}.</>
            : r.state === "active" ? <>In progress at {item.progress || 0}%. At the current pace it finishes {schFmt(r.end)}{r.vsPlan ? ` (${schSigned(r.vsPlan)} vs current plan)` : ""}.</>
            : r.state === "done" ? <>Finished {schFmt(r.end)}{r.vsBase ? ` — ${schSigned(r.vsBase)} vs baseline` : ""}.</>
            : <>Starts as planned; nothing upstream is holding it back.</>}
        </div>
        <div style={{ fontSize: 13, lineHeight: 1.65, color: NX.sub }}>
          {downstream.length ? <>Drives {downstream.length} downstream item{downstream.length > 1 ? "s" : ""}: {downstream.slice(0, 3).map(id => byId[id].name).join(", ")}{downstream.length > 3 ? "…" : ""}.</> : "Nothing depends on this item."}
          {r.vsTarget !== null && <> Forecast is <b style={{ color: r.vsTarget > 0 ? "#B42318" : "#0B6B53" }}>{r.vsTarget > 0 ? `${r.vsTarget}d after` : r.vsTarget < 0 ? `${-r.vsTarget}d before` : "on"}</b> its target.</>}
        </div>
      </div>

      {/* dates */}
      <div style={sect}>
        <span style={cap}>Dates</span>
        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
          {field("Planned start", "plannedStart")}{field("Planned end", "plannedEnd")}
          {field("Actual start", "actualStart")}{field("Actual end", "actualEnd")}
        </div>
        {field("Target date", "target")}
        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10, fontSize: 12.5, color: NX.sub }}>
          <div>Duration<div style={{ fontSize: 15, fontWeight: 700, color: NX.text }}>{r.plannedDur}d plan</div></div>
          <div>Forecast<div style={{ fontSize: 15, fontWeight: 700, color: r.dur > r.plannedDur ? "#B42318" : NX.text }}>{r.dur}d · {schFmt(r.start)} – {schFmt(r.end)}</div></div>
        </div>
        <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
          <span style={{ fontSize: 11.5, color: NX.sub, fontWeight: 500, display: "flex", justifyContent: "space-between" }}>Progress<b style={{ color: NX.text }}>{item.progress || 0}%</b></span>
          <input type="range" min={0} max={100} step={5} value={item.progress || 0} onChange={e => onPatch({ progress: Number(e.target.value) })} style={{ accentColor: NX.accent }} />
        </label>
      </div>

      {/* baseline */}
      <div style={sect}>
        <span style={cap}>Baseline</span>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: 13 }}>
          <span>{schFmt(schParse(item.baselineStart))} – {schFmt(schParse(item.baselineEnd))}</span>
          <span style={{ fontWeight: 700, color: ch > 0 ? "#B42318" : ch < 0 ? "#0B6B53" : NX.sub }}>{schSigned(ch)} at finish</span>
        </div>
        <button type="button" onClick={() => onPatch({ baselineStart: item.plannedStart, baselineEnd: item.plannedEnd })} style={{ alignSelf: "flex-start", padding: "5px 12px", borderRadius: 999, border: `1px solid #D9E0EC`, background: "#fff", color: NX.sub, fontSize: 12, fontWeight: 600, cursor: "pointer", fontFamily: "inherit" }}>Re-baseline this item</button>
      </div>

      {/* buffer */}
      {item.kind !== "milestone" && (() => {
        const bf = item.buffer || null, mode = bf?.mode || "none", used = Math.max(0, Math.min(r.band, r.vsBase));
        const setMode = (m) => onPatch({ buffer: m === "none" ? null : { mode: m, value: bf?.value || (m === "pct" ? 10 : 7) } });
        const seg = (m, label) => <button key={m} type="button" onClick={() => setMode(m)} aria-pressed={mode === m} style={{ flex: 1, padding: "6px 0", border: "none", borderRadius: 999, background: mode === m ? "#fff" : "transparent", boxShadow: mode === m ? "0 1px 3px rgba(13,21,48,0.14)" : "none", color: mode === m ? NX.text : NX.sub, fontSize: 12.5, fontWeight: 600, cursor: "pointer", fontFamily: "inherit" }}>{label}</button>;
        return (
          <div style={sect}>
            <span style={cap}>Buffer</span>
            <div style={{ display: "flex", gap: 2, padding: 3, borderRadius: 999, background: "#EEF1F6" }}>{seg("none", "None")}{seg("days", "Days")}{seg("pct", "% of duration")}</div>
            {mode !== "none" && (
              <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12.5, color: NX.sub }}>
                <input type="number" min={1} max={mode === "pct" ? 100 : 365} value={bf?.value ?? ""} onChange={e => onPatch({ buffer: { mode, value: Math.max(0, Number(e.target.value)) } })} style={{ ...inp, width: 84 }} />
                {mode === "pct" ? "% of baseline duration" : "days after the forecast finish"}
              </label>
            )}
            {mode !== "none" && r.band > 0 && (
              <>
                <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12.5, color: NX.sub }}><span>Buffer {r.band}d</span><b style={{ color: r.vsBase > r.band ? "#9A3B2E" : NX.text }}>{used}d used{r.vsBase > r.band ? ` · ${r.vsBase - r.band}d over` : ""}</b></div>
                <div style={{ height: 6, borderRadius: 3, background: "#EEF1F6", overflow: "hidden" }}><div style={{ width: `${Math.min(100, Math.round(used / r.band * 100))}%`, height: "100%", background: r.vsBase > r.band ? "#C98A80" : "#9FB3D9" }} /></div>
              </>
            )}
            <span style={{ fontSize: 11.5, color: NX.weak, lineHeight: 1.5 }}>A reserved margin after the forecast. Slip against the baseline is absorbed by it first; only the excess is flagged.</span>
          </div>
        );
      })()}

      {/* confidence */}
      <div style={sect}>
        <span style={cap}>Confidence</span>
        <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
          <span style={{ fontSize: 11.5, color: NX.sub, fontWeight: 500, display: "flex", justifyContent: "space-between" }}>This item alone<b style={{ color: schConfColor(r.own) }}>{Math.round(r.own * 100)}%</b></span>
          <input type="range" min={0} max={100} step={5} value={Math.round((typeof item.confidence === "number" ? item.confidence : 0.7) * 100)} onChange={e => onPatch({ confidence: Number(e.target.value) / 100 })} disabled={r.state === "done"} style={{ accentColor: NX.accent }} />
        </label>
        <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12.5, color: NX.sub }}><span>After dependencies</span><b style={{ color: schConfColor(r.eff) }}>{Math.round(r.eff * 100)}%</b></div>
        <div style={{ height: 6, borderRadius: 3, background: "#EEF1F6", overflow: "hidden" }}><div style={{ width: `${Math.round(r.eff * 100)}%`, height: "100%", background: schConfColor(r.eff) }} /></div>
        <span style={{ fontSize: 11.5, color: NX.weak, lineHeight: 1.5 }}>A chain is only as confident as its weakest link, so confidence can only fall as it flows downstream.</span>
      </div>

      {/* dependencies */}
      <div style={sect}>
        <span style={cap}>Depends on (finish → start)</span>
        <div style={{ display: "flex", flexDirection: "column", gap: 4, maxHeight: 150, overflow: "auto" }}>
          {cand.length === 0 && <span style={{ fontSize: 12.5, color: NX.weak }}>No other items to link.</span>}
          {cand.map(i => (
            <label key={i.id} style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12.5, color: NX.text, cursor: "pointer" }}>
              <input type="checkbox" checked={(item.deps || []).includes(i.id)} onChange={() => toggleDep(i.id)} style={{ accentColor: NX.accent }} />{i.name}
            </label>
          ))}
        </div>
        {downstream.length > 0 && <div style={{ fontSize: 12.5, color: NX.sub }}>Unblocks: {(rel.succ[item.id] || []).map(id => byId[id].name).join(", ")}</div>}
        {upstream.length > 0 && <div style={{ fontSize: 12, color: NX.weak }}>{upstream.length} upstream item{upstream.length > 1 ? "s" : ""} in the chain</div>}
      </div>

      {/* what-if */}
      {r.state !== "done" && (
        <div style={{ ...sect, borderBottom: "none" }}>
          <span style={cap}>What if this slips?</span>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <input type="number" min={1} max={90} value={impactDays} onChange={e => setImpactDays(Math.max(1, Math.min(90, Number(e.target.value) || 1)))} aria-label="Days of delay" style={{ ...inp, width: 72 }} />
            <span style={{ fontSize: 12.5, color: NX.sub }}>days later</span>
            <div style={{ flex: 1 }} />
            <button type="button" onClick={() => setWhatIf(wi ? null : { id: item.id, days: impactDays })} style={{ padding: "6px 12px", borderRadius: 999, border: wi ? `1px solid #D9E0EC` : "none", background: wi ? "#fff" : NX.accent, color: wi ? NX.sub : "#fff", fontSize: 12, fontWeight: 600, cursor: "pointer", fontFamily: "inherit" }}>{wi ? "Clear preview" : "Preview on chart"}</button>
          </div>
          {impact.length === 0 ? <span style={{ fontSize: 12.5, color: NX.sub }}>No downstream change.</span> : (
            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              {impact.map(x => (
                <div key={x.id} style={{ display: "flex", justifyContent: "space-between", gap: 8, fontSize: 12.5 }}>
                  <span style={{ color: NX.text, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{byId[x.id].name}</span>
                  <span style={{ whiteSpace: "nowrap", color: NX.sub }}>→ {schFmt(x.end)} <b style={{ color: "#B42318" }}>{schSigned(x.d)}</b>{x.vs !== null && x.vs > 0 ? <span style={{ color: "#B42318" }}> · {x.vs}d past target</span> : null}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </aside>
  );
}

const RAIL_ICONS = {
  Top: <><rect x="3" y="3" width="7" height="7" rx="1.5" /><rect x="14" y="3" width="7" height="7" rx="1.5" /><rect x="3" y="14" width="7" height="7" rx="1.5" /><rect x="14" y="14" width="7" height="7" rx="1.5" /></>,
  Timeline: <><rect x="3" y="4" width="18" height="16" rx="2.5" /><path d="M3 9h18" /><path d="M7 13h6M10 16.5h7" /></>,
  Gravity: <><circle cx="12" cy="12" r="2.5" /><circle cx="5" cy="6" r="2" /><circle cx="19" cy="6" r="2" /><circle cx="6" cy="19" r="2" /><circle cx="19" cy="18" r="2" /><path d="M10.2 10.6L6.3 7.4M13.8 10.6l3.9-3.2M10.5 13.6l-3.3 3.8M13.7 13.4l4 3.3" /></>,
  Team: <><circle cx="9" cy="8" r="3.2" /><path d="M3 20c0-3.3 2.7-6 6-6s6 2.7 6 6" /><circle cx="17" cy="9" r="2.4" /><path d="M16 14.2c2.9.2 5 2.5 5 5.8" /></>,
  Glossary: <><path d="M4 19.5V5a2 2 0 0 1 2-2h13v14H6a2 2 0 0 0-2 2.5zm0 0A2 2 0 0 0 6 21h13v-4" /></>,
};

export default function App() {
  const [projects, setProjects] = useState(INITIAL_PROJECTS);
  const [selected, setSelected] = useState(INITIAL_PROJECTS[0]);
  const [ghostOpen, setGhostOpen]   = useState(false);
  const [ghostHintDismissed, setGhostHintDismissed] = useState(() => {
    try { return localStorage.getItem("metis_ghost_hint_dismissed") === "1"; } catch { return false; }
  });
  const [createOpen, setCreateOpen] = useState(false);
  const [activeNavTab, setActiveNavTab] = useState("Top");
  const [glFocus, setGlFocus] = useState(null);     // Gravity -> Glossary jump
  const [gravFocus, setGravFocus] = useState(null); // Glossary -> Gravity jump
  const [axisOpen, setAxisOpen] = useState(null); // "S" | "D" | null — Top の Static/Dynamic カードで開閉
  const [alertOpen, setAlertOpen] = useState(true);
  const [selectedTask, setSelectedTask] = useState(null); // Task詳細パネル用
  const [taskEditBuf, setTaskEditBuf] = useState(null);
  const [ghostApplyTarget, setGhostApplyTarget] = useState(null); // {type, rows}
  const [ghostPulses, setGhostPulses] = useState([]);   // 表示中の通知スタック
  const [ghostContext, setGhostContext] = useState(null); // Ghost展開時の初期クエリ
  const [sortBy, setSortBy] = useState("created_desc"); // created_desc | created_asc | score_asc | name_asc
  const [showArchived, setShowArchived] = useState(false); // Project選択: アクティブ/Archive表示切替
  const [pickerOpen, setPickerOpen] = useState(false);   // ヘッダーのProject選択ポップオーバー
  const [lang, setLang] = useState(readLang), langRef = useRef(lang);   // UI language: "en" | "ja" (the icon rail stays English)
  useEffect(() => startI18n(document.body, () => langRef.current), []);
  useEffect(() => { langRef.current = lang; saveLang(lang); try { document.documentElement.lang = lang; } catch {} applyLang(document.body, lang); }, [lang]);
  const [acctOpen, setAcctOpen] = useState(false);       // アイコンバーのアカウントメニュー
  const [dropNote, setDropNote] = useState("");          // TopのDrop zoneの受け取り結果
  const [ghostIncoming, setGhostIncoming] = useState(null); // Drop zoneからGhostへ渡すファイル
  const [nextActCache, setNextActCache] = useState({});   // Next best actions: Projectごとの提案キャッシュ
  const pulseTimers = useRef([]);

  // ── 認証・DB同期(Supabase) ──
  const [session, setSession] = useState(null);
  const [authLoading, setAuthLoading] = useState(true); // 初回のセッション確認中
  const [dbLoaded, setDbLoaded] = useState(false); // Log in後、自分のProjectをDBから読み込み終えたか

  // ── オンボーディング(未Log in時のスライドショー) ──
  // 一度見た端末ではlocalStorageに記録し、次回以降はスキップしてLoginScreenへ直行する
  const [onboardingSeen, setOnboardingSeen] = useState(() => {
    try { return localStorage.getItem("metis_onboarding_seen") === "1"; } catch { return false; }
  });
  const [loginInitialMode, setLoginInitialMode] = useState("signin"); // スライドショーの「テスターとしてSign up」からはsignupで開始

  // 起動時に既存セッションを確認し、以降はLog in/ログアウトを監視する
  useEffect(() => {
    supabase.auth.getSession().then(({ data }) => {
      setSession(data.session);
      setAuthLoading(false);
    });
    const { data: listener } = supabase.auth.onAuthStateChange((_event, newSession) => {
      setSession(newSession);
      if (!newSession) {
        // ログアウト時はDemo/Sampleのみの状態に戻す
        setDbLoaded(false);
        setProjects(INITIAL_PROJECTS);
        setSelected(INITIAL_PROJECTS[0]);
      }
    });
    return () => listener.subscription.unsubscribe();
  }, []);

  // DBのidColumnはuuid型のため、Projectの数値id(Date.now()由来)を決定論的にuuid形式の文字Columnへ変換する
  // 同じ数値idからは常に同じuuid文字Columnが生成されるため、upsert時の一意キーとして機能する
  const numericIdToUuid = (numId) => {
    const hex = numId.toString(16).padStart(32, "0");
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
  };

  // Log inが確認できたら、自分のProjectをDBから読み込み、固定のDemo/Sampleと合体する
  useEffect(() => {
    if (!session) return;
    (async () => {
      const { data, error } = await supabase.from("projects").select("id, data").eq("user_id", session.user.id);
      if (error) { console.error("Project load error:", error); setDbLoaded(true); return; }
      const dbProjects = (data || []).map(row => row.data).sort((a, b) => b.id - a.id); // 新しい順
      setProjects([...dbProjects, ...INITIAL_PROJECTS]);
      setDbLoaded(true);
    })();
  }, [session]);

  // Projectが変化するたびに、Demo/Sample以外をDBへSaveする(Log in後・DB読込Done後のみ)
  useEffect(() => {
    if (!session || !dbLoaded) return;
    projects.filter(p => !p.isSample).forEach(async (p) => {
      const { error } = await supabase.from("projects").upsert({ id: numericIdToUuid(p.id), user_id: session.user.id, data: p, updated_at: new Date().toISOString() });
      if (error) console.error("Project save error:", p.id, error);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projects, session, dbLoaded]);

  const handleLogout = () => supabase.auth.signOut();

  // Project切り替え時にGhostパルスをSchedule
  useEffect(() => {
    pulseTimers.current.forEach(clearTimeout);
    pulseTimers.current = [];
    setGhostPulses([]);
    const pulses = GHOST_PULSES[selected.id] || [];
    pulses.forEach(pulse => {
      const t = setTimeout(() => {
        setGhostPulses(prev => {
          if (prev.find(p => p.id === pulse.id)) return prev;
          return [...prev, { ...pulse, stackIndex: prev.length }];
        });
      }, pulse.delay);
      pulseTimers.current.push(t);
    });
    return () => pulseTimers.current.forEach(clearTimeout);
  }, [selected.id]);
  useEffect(() => {
    const h = (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key === "k") { e.preventDefault(); setGhostOpen(v => !v); }
      if (e.key === "Escape") { setGhostOpen(false); setCreateOpen(false); setPickerOpen(false); setAcctOpen(false); }
    };
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
  }, []);

  const nextCode = `PRJ-${String(projects.length + 1).padStart(3, "0")}`;
  const handleCreated = (newProject) => {
    setProjects(prev => [newProject, ...prev]);
    setSelected(newProject);
    setCreateOpen(false);
  };

  // Archive: 一覧から隠すが削除はしない(Restore可能)。Demo PRJ(isSample)は対象外。
  const handleArchive = (proj) => {
    setProjects(prev => prev.map(p => p.id === proj.id ? { ...p, archived: true } : p));
    if (selected?.id === proj.id) {
      const next = projects.find(p => p.id !== proj.id && !p.archived);
      if (next) setSelected(next);
    }
  };
  const handleRestore = (proj) => {
    setProjects(prev => prev.map(p => p.id === proj.id ? { ...p, archived: false } : p));
  };

  const visibleProjects = projects.filter(p => showArchived ? p.archived : !p.archived);
  const sortedProjects = [...visibleProjects].sort((a, b) => {
    if (sortBy === "created_asc")  return a.id - b.id;
    if (sortBy === "score_asc")    return a.score - b.score; // 危険な(スコアが低い)順
    if (sortBy === "name_asc")     return a.name.localeCompare(b.name, "ja");
    return b.id - a.id; // created_desc (default)
  });
  const archivedCount = projects.filter(p => p.archived).length;

  // Stakeholdersタブでの編集(役割名・Scope of work・メモ・体制構造)をprojectに永続化する
  const handleStakeholderChartChange = (chart) => {
    if (!selected) return;
    setProjects(prev => prev.map(pr => pr.id === selected.id ? { ...pr, stakeholderChart: chart } : pr));
    setSelected(prevSel => (prevSel && prevSel.id === selected.id) ? { ...prevSel, stakeholderChart: chart } : prevSel);
  };

  // GhostでCSV取り込み→"stakeholders"と判定された場合、role/name/parent行から
  // 体制図(nodes/edges)を組み立ててproject.stakeholderChartへ実際にApply。
  // (以前はここが未接続で、成功メッセージだけ出て実際は何も反映されないデッドコードだった)
  useEffect(() => {
    if (!ghostApplyTarget || ghostApplyTarget.type !== "stakeholders" || !selected) return;
    const rows = ghostApplyTarget.rows || [];
    if (rows.length === 0 || !("role" in (rows[0] || {}))) { setGhostApplyTarget(null); return; }

    const chart = layoutOrgTree(rows);

    setProjects(prev => prev.map(pr => pr.id === selected.id ? { ...pr, stakeholderChart: chart } : pr));
    setSelected(prevSel => (prevSel && prevSel.id === selected.id) ? { ...prevSel, stakeholderChart: chart } : prevSel);
    setGhostApplyTarget(null);
  }, [ghostApplyTarget]);

  // GhostでCSV取り込み→"schedule"と判定された場合、Claudeが正規化したtasks配Columnを
  // project.tasksへ実際にApply(以前はここも未接続で反映されなかった)。
  useEffect(() => {
    if (!ghostApplyTarget || ghostApplyTarget.type !== "schedule" || !selected) return;
    const tasks = ghostApplyTarget.tasks;
    if (!tasks || !tasks.length) { setGhostApplyTarget(null); return; }
    setProjects(prev => prev.map(pr => pr.id === selected.id ? { ...pr, tasks, schedule: undefined } : pr));
    setSelected(prevSel => (prevSel && prevSel.id === selected.id) ? { ...prevSel, tasks, schedule: undefined } : prevSel);
    setGhostApplyTarget(null);
  }, [ghostApplyTarget]);

  // Ghostが抽出したNode/Edge(Excel Edge Ontology準拠)をproject.gravityへマージする。
  // 既存Nodesは重複させず、新規NodesのみAdd。表示側(GravityView)は既存の
  // coupling/depStr/changeProb/commFreqを前提にしているため、ここで一度だけ
  // strength/frequency/edge_typeから互換値を計算してNodesに直接持たせる
  // (GravityView側のコードは変更不要)。
  const handleGravityExtract = (extracted) => {
    if (!selected) return;
    const chart = mergeExtractedGravity(selected.gravity, extracted);
    setProjects(prev => prev.map(pr => pr.id === selected.id ? { ...pr, gravity: chart } : pr));
    setSelected(prevSel => (prevSel && prevSel.id === selected.id) ? { ...prevSel, gravity: chart } : prevSel);
  };

  // GravityViewの＋ボタン(手動でのNodes/エッジAdd・削除)から呼ばれる。
  // handleGravityExtractと同じ「gravity全体を丸ごと置き換える」方式で統一する。
  // Timelineタブの編集(日付・依存・確度・ベースラインなど)。items全体を丸ごと置き換える。
  const handleScheduleChange = (schedule) => {
    if (!selected) return;
    setProjects(prev => prev.map(pr => pr.id === selected.id ? { ...pr, schedule } : pr));
    setSelected(prevSel => (prevSel && prevSel.id === selected.id) ? { ...prevSel, schedule } : prevSel);
  };

  const handleGravityUpdate = (nextGravity) => {
    if (!selected) return;
    setProjects(prev => prev.map(pr => pr.id === selected.id ? { ...pr, gravity: nextGravity } : pr));
    setSelected(prevSel => (prevSel && prevSel.id === selected.id) ? { ...prevSel, gravity: nextGravity } : prevSel);
  };

  const p = selected;
  const st = STATUS[p.status];
  const avgStatic  = Math.round(Object.values(p.static || {schedule:0,tasks:0,risk:0}).reduce((a,v)=>a+v,0)/3);
  const avgDynamic = Math.round(Object.values(p.dynamic || {stakeholder:0,team:0,decision:0}).reduce((a,v)=>a+v,0)/3);
  const portfolioAvg = Math.round(projects.reduce((a,pr)=>a+pr.score,0)/projects.length);

  // 認証状態の出し分け。ここまでに全hooksの呼び出しがDoneしているため、
  // ここで早期returnしてもHooksの呼び出し順は崩れない(GravityViewで踏んだ不具合と同じ轍を踏まない)。
  if (authLoading) {
    return <div style={{ height: "100%", display: "flex", alignItems: "center", justifyContent: "center", color: C.textWeak, fontFamily: FONT, fontSize: 13 }}>Loading…</div>;
  }
  if (!session) {
    if (!onboardingSeen) {
      return (
        <OnboardingSlideshow
          onFinish={() => {
            try { localStorage.setItem("metis_onboarding_seen", "1"); } catch {}
            setOnboardingSeen(true);
            setLoginInitialMode("signup");
          }}
          onSkipToLogin={() => {
            try { localStorage.setItem("metis_onboarding_seen", "1"); } catch {}
            setOnboardingSeen(true);
            setLoginInitialMode("signin");
          }}
        />
      );
    }
    return <LoginScreen initialMode={loginInitialMode} onBack={() => setOnboardingSeen(false)} />;
  }

  const gNodes = p.isSample ? getSampleGravityNodes() : (p.gravity?.nodes || []);
  const gEdges = p.isSample ? ONT_GRAVITY_EDGES : (p.gravity?.edges || []);
  const critCount = (p.alerts || []).filter(a => a.level === "critical").length;
  const trendArr = p.trend || [];
  const dScore = trendArr.length > 1 ? (trendArr[trendArr.length - 1] - trendArr[trendArr.length - 2]) / 10 : null;
  const KPAL = {
    healthy:  { bg: "#E1F4EC", bd: "#CBE9DC", ic: "#BDE8D6", fg: "#0B6B53" },
    warn:     { bg: "#FFF1D6", bd: "#F5DDA6", ic: "#FFE0A1", fg: "#8A5300" },
    critical: { bg: "#FDE7E4", bd: "#F6CBC5", ic: "#F8C5BE", fg: "#9C1F14" },
    blue:     { bg: "#E3F1FF", bd: "#BFDDFB", ic: "#BCDDFD", fg: "#1B4796" },
    teal:     { bg: "#E3FBF1", bd: "#BFF0DC", ic: "#B6F9DD", fg: "#0B6B53" },
  };
  const kpis = [
    { title: "Structure health score", value: to10(p.score), suffix: `/ 10${dScore !== null ? ` · ${dScore >= 0 ? "+" : ""}${dScore.toFixed(1)} vs prev.` : ""}`, pal: KPAL[p.status] || KPAL.healthy, icon: <path d="M3 12h4l2-5 4 10 2-5h6" /> },
    { axis: "S", title: "Static axis", value: to10(avgStatic), suffix: "/ 10 · schedule, tasks, risk", pal: KPAL.blue, icon: <><rect x="4" y="4" width="16" height="16" rx="3" /><path d="M8 12h8" /></> },
    { axis: "D", title: "Dynamic axis", value: to10(avgDynamic), suffix: "/ 10 · people, team, decisions", pal: KPAL.teal, icon: <><circle cx="12" cy="12" r="8" /><path d="M12 8v4l3 2" /></> },
    { title: "Critical alerts", value: String(critCount), suffix: critCount ? "need attention" : "all clear", pal: critCount ? KPAL.critical : KPAL.healthy, icon: <><path d="M12 3l9 16H3z" /><path d="M12 10v4M12 17h.01" /></> },
  ];
  const card = { background: NX.card, border: `1px solid ${NX.line}`, borderRadius: 24, boxSizing: "border-box" };
  const h2s = { margin: 0, fontSize: 19, fontWeight: 700, color: NX.text };
  const pill = { display: "inline-flex", alignItems: "center", gap: 8, padding: "8px 14px", background: "#fff", border: `1px solid #D9E0EC`, borderRadius: 999, fontSize: 14, fontWeight: 600, color: NX.text, cursor: "pointer", fontFamily: "inherit" };
  const taskInput = { width: "100%", padding: "8px 11px", border: `1px solid ${NX.line}`, borderRadius: 10, fontSize: 13, color: NX.text, background: "#F5F8FC", outline: "none", boxSizing: "border-box", fontFamily: "inherit" };
  const taskCap = { fontSize: 11, fontWeight: 600, color: NX.weak, letterSpacing: "0.06em", textTransform: "uppercase", marginBottom: 5 };

  const handleDropFiles = (fileList) => {
    const arr = Array.from(fileList || []);
    if (!arr.length) return;
    const ok = arr.filter(f => /\.(csv|txt|docx)$/i.test(f.name));
    const ng = arr.length - ok.length;
    if (!ok.length) { setDropNote("Unsupported file type. Word (.docx), CSV and TXT only for now."); return; }
    setDropNote(`${ok[0].name} sent to Metis AI for extraction.` + (ok.length > 1 ? " Metis AI reads one file at a time — drop the others after applying." : "") + (ng ? ` ${ng} unsupported file${ng > 1 ? "s" : ""} skipped (Word .docx / CSV / TXT only for now).` : ""));
    setGhostIncoming({ files: ok, n: Date.now() });
    setGhostOpen(true);
  };

  const NAV_ITEMS = ["Top", "Timeline", "Gravity", "Team", "Glossary"];
  const acctInitial = ((session.user.email || "A")[0] || "A").toUpperCase();

  return (
    <div style={{ height: "100%", display: "flex", background: NX.bg, fontFamily: FONT, color: NX.text }}>
      <style>{`
        @import url('https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&family=Noto+Sans+JP:wght@400;500;600;700&display=swap');
        * { box-sizing: border-box; margin: 0; padding: 0; }
        ::-webkit-scrollbar { width: 6px; height: 6px; }
        ::-webkit-scrollbar-track { background: transparent; }
        ::-webkit-scrollbar-thumb { background: #C3CCDD; border-radius: 3px; }
        ::placeholder { color: #A9B3C7; opacity: 1; }
        ::-webkit-input-placeholder { color: #A9B3C7; }
        ::-moz-placeholder { color: #A9B3C7; opacity: 1; }
        .mx-rail-item { transition: background 0.15s; }
        .mx-rail-item:not([aria-current]):hover { background: rgba(255,255,255,0.16) !important; }
        .mx-rail-item[aria-current]:hover { background: rgba(5,16,92,0.2) !important; }
      `}</style>
      <script src="https://cdnjs.cloudflare.com/ajax/libs/Chart.js/4.4.1/chart.umd.js" />

      {/* ICON RAIL */}
      <nav aria-label="Main navigation" data-i18n="off" style={{ flex: "0 0 84px", display: "flex", flexDirection: "column", alignItems: "center", gap: 6, padding: "20px 0", background: `linear-gradient(185deg, ${NX.rail1}, ${NX.rail2})`, boxShadow: "4px 0 22px rgba(15,47,196,0.28)", position: "relative", zIndex: 5 }}>
        <div role="img" aria-label="Metis" style={{ width: 68, height: 48, display: "flex", alignItems: "center", justifyContent: "center", marginBottom: 14 }}>
          <svg width="41" height="28" viewBox="30 50 144 100" aria-hidden="true" style={{ display: "block" }}>
            <g transform="translate(80,100)" stroke="#fff" strokeWidth="7.65" fill="none" strokeLinejoin="miter">
              <polygon points="-44.1,0 0,-44.1 44.1,0 0,44.1" />
              <polygon points="0,0 44.1,-44.1 88.2,0 44.1,44.1" />
            </g>
          </svg>
        </div>
        {NAV_ITEMS.map(key => {
          const on = activeNavTab === key;
          return (
            <button key={key} type="button" className="mx-rail-item" aria-label={key} aria-current={on ? "page" : undefined} onClick={() => setActiveNavTab(key)}
              style={{ width: 68, padding: "10px 0 8px", display: "flex", flexDirection: "column", alignItems: "center", gap: 4, background: on ? "rgba(5,16,92,0.42)" : "transparent", border: "1px solid transparent", borderRadius: 16, color: "#fff", boxShadow: "none", cursor: "pointer", fontFamily: "inherit" }}>
              <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{RAIL_ICONS[key]}</svg>
              <span style={{ fontSize: 11, fontWeight: on ? 600 : 500, opacity: on ? 1 : 0.92 }}>{key}</span>
            </button>
          );
        })}
        <div style={{ marginTop: "auto", display: "flex", flexDirection: "column", alignItems: "center", gap: 14 }}>
          <button type="button" aria-label="Ask Metis AI" title="Ask Metis AI (⌘K)" onClick={() => setGhostOpen(true)}
            style={{ width: 48, height: 48, display: "flex", alignItems: "center", justifyContent: "center", background: "rgba(255,255,255,0.18)", border: "1px solid rgba(255,255,255,0.45)", borderRadius: 16, color: "#fff", cursor: "pointer" }}>
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8z" /><path d="M19 16v4M17 18h4" /></svg>
          </button>
        </div>
      </nav>

      {/* MAIN */}
      <main style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column", overflow: "hidden" }}>

        {/* Header */}
        <header style={{ flex: "0 0 auto", display: "flex", flexWrap: "wrap", alignItems: "center", gap: 12, padding: "20px 28px 14px", position: "relative", zIndex: 30 }}>
          <div style={{ position: "relative" }}>
            <button type="button" onClick={() => setPickerOpen(v => !v)} style={pill} aria-haspopup="listbox" aria-expanded={pickerOpen}>
              {selected.name || "Select project"}
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M6 9l6 6 6-6" /></svg>
            </button>
            {pickerOpen && (
              <>
                <div onClick={() => setPickerOpen(false)} style={{ position: "fixed", inset: 0, zIndex: 40 }} />
                <div style={{ position: "absolute", top: "calc(100% + 8px)", left: 0, width: 340, maxHeight: "calc(72vh / var(--ui-scale, 1))", display: "flex", flexDirection: "column", overflow: "hidden", zIndex: 41, ...card, boxShadow: "0 12px 32px rgba(13,21,48,0.18)" }}>
                  <div style={{ padding: "12px 16px 8px", display: "flex", alignItems: "center", justifyContent: "space-between", flexShrink: 0 }}>
                    <span style={{ fontSize: 12, color: NX.weak, fontWeight: 600, letterSpacing: "0.06em" }}>{showArchived ? "ARCHIVED" : "PROJECTS"} · {sortedProjects.length}</span>
                    {!showArchived && (
                      <button onClick={() => { setPickerOpen(false); setCreateOpen(true); }}
                        style={{ display: "flex", alignItems: "center", gap: 4, padding: "5px 12px", background: NX.accent, color: "#fff", border: "none", borderRadius: 999, fontSize: 12.5, fontWeight: 600, cursor: "pointer", fontFamily: "inherit" }}>
                        <span style={{ fontSize: 15, lineHeight: 1 }}>+</span> New
                      </button>
                    )}
                  </div>
                  {!showArchived && (
                    <div style={{ padding: "0 16px 8px", flexShrink: 0 }}>
                      <select value={sortBy} onChange={e => setSortBy(e.target.value)}
                        style={{ width: "100%", fontSize: 12.5, color: NX.sub, background: "#F5F8FC", border: `1px solid ${NX.line}`, borderRadius: 10, padding: "6px 8px", cursor: "pointer", fontFamily: "inherit" }}>
                        <option value="created_desc">Created (newest first)</option>
                        <option value="created_asc">Created (oldest first)</option>
                        <option value="score_asc">Health score (riskiest first)</option>
                        <option value="name_asc">Name</option>
                      </select>
                    </div>
                  )}
                  <div style={{ flex: 1, overflow: "auto", borderTop: `1px solid ${NX.line}` }}>
                    {sortedProjects.map(proj => (
                      <ProjectListRow key={proj.id} project={proj} selected={selected?.id === proj.id}
                        onClick={(pr) => { setSelected(pr); setPickerOpen(false); }}
                        onArchive={!showArchived ? handleArchive : null}
                        onRestore={showArchived ? handleRestore : null} />
                    ))}
                    {!showArchived && sortedProjects.length === 0 && (
                      <div style={{ padding: "24px 14px", fontSize: 13, color: NX.weak, textAlign: "center" }}>No projects yet</div>
                    )}
                  </div>
                  <div style={{ padding: "8px 16px", borderTop: `1px solid ${NX.line}`, flexShrink: 0 }}>
                    <button onClick={() => setShowArchived(v => !v)} style={{ fontSize: 12.5, color: NX.weak, background: "none", border: "none", cursor: "pointer", padding: 0, fontFamily: "inherit" }}>
                      {showArchived ? "← Back to active projects" : `Archived (${archivedCount})`}
                    </button>
                  </div>
                </div>
              </>
            )}
          </div>
          <button type="button" onClick={() => setCreateOpen(true)} aria-label="New project"
            style={{ display: "inline-flex", alignItems: "center", gap: 6, padding: "9px 16px", borderRadius: 999, border: `1px solid ${NX.accent}`, background: "#fff", color: NX.accent, fontSize: 14, fontWeight: 600, cursor: "pointer", fontFamily: "inherit" }}>
            <span style={{ fontSize: 17, lineHeight: 1 }}>+</span> New project
          </button>
          {(activeNavTab === "Team" || activeNavTab === "Glossary" || activeNavTab === "Timeline") && (
            <h1 style={{ margin: 0, fontSize: 22, fontWeight: 700, letterSpacing: "-0.01em" }}>{activeNavTab}</h1>
          )}
          <div style={{ flex: "1 1 0" }} />
          <div style={{ position: "relative" }}>
            <button type="button" onClick={() => { setGhostOpen(true); if (!ghostHintDismissed) { setGhostHintDismissed(true); try { localStorage.setItem("metis_ghost_hint_dismissed", "1"); } catch {} } }} style={pill}>
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke={NX.accent} strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8z" /></svg>
              Metis AI
              <span aria-hidden="true" style={{ width: 9, height: 9, borderRadius: "50%", background: "#22A06B" }} />
              <span style={{ fontSize: 11, color: NX.weak, fontWeight: 500 }}>⌘K</span>
            </button>
            {!ghostHintDismissed && (
              <div style={{ position: "absolute", top: "calc(100% + 10px)", right: 0, width: 250, background: NX.accent, color: "#fff", borderRadius: 14, padding: "10px 12px", fontSize: 12, lineHeight: 1.6, boxShadow: "0 8px 24px rgba(0,0,0,0.18)", zIndex: 50 }}>
                <div style={{ position: "absolute", top: -5, right: 28, width: 10, height: 10, background: NX.accent, transform: "rotate(45deg)" }} />
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 8 }}>
                  <span>This is Metis AI. Ask anything about the project, or say “remember this” to save information.</span>
                  <span onClick={(e) => { e.stopPropagation(); setGhostHintDismissed(true); try { localStorage.setItem("metis_ghost_hint_dismissed", "1"); } catch {} }}
                    style={{ cursor: "pointer", fontSize: 14, lineHeight: 1, flexShrink: 0, opacity: 0.85 }}>×</span>
                </div>
              </div>
            )}
          </div>
          <div style={{ position: "relative" }}>
            <button type="button" aria-label="Account" onClick={() => setAcctOpen(v => !v)}
            style={{ width: 40, height: 40, flex: "none", borderRadius: "50%", background: "linear-gradient(135deg,#F6D58A,#E39A1F)", color: "#3A2600", display: "flex", alignItems: "center", justifyContent: "center", fontWeight: 700, fontSize: 15, border: "none", cursor: "pointer", fontFamily: "inherit" }}>{acctInitial}</button>
            {acctOpen && (
          <>
            <div onClick={() => setAcctOpen(false)} style={{ position: "fixed", inset: 0, zIndex: 40 }} />
            <div style={{ position: "absolute", right: 0, top: "calc(100% + 10px)", width: 250, zIndex: 41, ...card, padding: "14px 16px", boxShadow: "0 12px 32px rgba(13,21,48,0.18)" }}>
              <div style={{ fontSize: 11, color: NX.weak, fontWeight: 600, letterSpacing: "0.06em", marginBottom: 4 }}>SIGNED IN AS</div>
              <div style={{ fontSize: 13.5, color: NX.text, wordBreak: "break-all", marginBottom: 12 }}>{session.user.email}</div>
              <div style={{ fontSize: 11, color: NX.weak, fontWeight: 600, letterSpacing: "0.06em", marginBottom: 6 }}>LANGUAGE</div>
              <div data-i18n="off" role="group" aria-label="Language" style={{ display: "flex", gap: 2, padding: 3, borderRadius: 999, background: "#EEF1F6", marginBottom: 12 }}>
                {[["ja", "日本語"], ["en", "English"]].map(([k, label]) => (
                  <button key={k} type="button" aria-pressed={lang === k} onClick={() => setLang(k)}
                    style={{ flex: 1, padding: "6px 0", border: "none", borderRadius: 999, background: lang === k ? "#fff" : "transparent", boxShadow: lang === k ? "0 1px 3px rgba(13,21,48,0.14)" : "none", color: lang === k ? NX.text : NX.sub, fontSize: 12.5, fontWeight: 600, cursor: "pointer", fontFamily: "inherit" }}>{label}</button>
                ))}
              </div>
              <button onClick={handleLogout} style={{ width: "100%", padding: "8px 0", fontSize: 13, fontWeight: 600, color: NX.sub, background: "#fff", border: `1px solid #D9E0EC`, borderRadius: 999, cursor: "pointer", fontFamily: "inherit" }}>Log out</button>
              <div style={{ fontSize: 11, color: NX.weak, marginTop: 10, textAlign: "center" }}>Metis alpha v0.3.0</div>
            </div>
          </>
        )}
          </div>
        </header>

        {/* Page body */}
        {activeNavTab === "Glossary" ? (
          <div style={{ flex: 1, minHeight: 0, margin: "0 28px 24px", ...card, overflow: "hidden", display: "flex" }}>
            <GlossaryView focus={glFocus} canJump={!!p.isSample} onOpenInGravity={(term) => { setGravFocus({ term, nonce: Date.now() }); setActiveNavTab("Gravity"); }} />
          </div>
        ) : activeNavTab === "Timeline" ? (
          <div style={{ flex: 1, minHeight: 0, margin: "0 28px 24px", ...card, overflow: "hidden", display: "flex" }}>
            <ScheduleView project={p} onChange={handleScheduleChange} />
          </div>
        ) : activeNavTab === "Team" ? (
          <div style={{ flex: 1, minHeight: 0, margin: "0 28px 24px", ...card, overflow: "hidden", display: "flex" }}>
            <StakeholderView project={selected} onChange={handleStakeholderChartChange} />
          </div>
        ) : activeNavTab === "Gravity" ? (
          <div style={{ flex: 1, minHeight: 0, overflow: "auto", padding: "0 28px 28px" }}>
            <GravityView project={p} onUpdateGravity={handleGravityUpdate} focus={gravFocus} onOpenGlossary={(term) => { setGlFocus({ term, nonce: Date.now() }); setActiveNavTab("Glossary"); }} />
          </div>
        ) : (
          <div style={{ flex: 1, minHeight: 0, overflow: "auto", padding: "0 28px 32px", display: "flex", flexDirection: "column", gap: 14 }}>

            {/* Hero */}
            <section style={{ display: "flex", flexWrap: "wrap", gap: 16, alignItems: "flex-start", justifyContent: "space-between", padding: "26px 30px", borderRadius: 28, background: `linear-gradient(135deg, color-mix(in srgb, ${NX.accent} 13%, #ffffff), #ffffff 75%)`, border: `1px solid color-mix(in srgb, ${NX.accent} 22%, #ffffff)` }}>
              <div style={{ display: "flex", flexDirection: "column", gap: 12, minWidth: 0 }}>
                <div style={{ display: "inline-flex", alignItems: "center", gap: 8, alignSelf: "flex-start", padding: "6px 12px", borderRadius: 999, background: "#fff", border: `1px solid color-mix(in srgb, ${NX.accent} 28%, #ffffff)`, fontSize: 13, fontWeight: 600, color: NX.accent }}>
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" aria-hidden="true">{RAIL_ICONS.Top}</svg>
                  Metis / Top
                </div>
                <h1 style={{ margin: 0, fontSize: 36, lineHeight: 1.2, fontWeight: 700, letterSpacing: "-0.01em" }}>Project overview</h1>
                <p style={{ margin: 0, fontSize: 15.5, lineHeight: 1.6, color: NX.sub }}>{p.code ? `${p.code} · ` : ""}{gNodes.length} nodes · {gEdges.length} relations · {critCount} critical alert{critCount === 1 ? "" : "s"}</p>
                {(p.due || p.daysLeft) ? (
                  <div style={{ display: "inline-flex", alignItems: "center", gap: 8, alignSelf: "flex-start", padding: "7px 14px", borderRadius: 999, background: "#fff", border: "1px solid #D9E0EC", fontSize: 13.5, fontWeight: 500, color: "#2A3350" }}>
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" aria-hidden="true"><rect x="3" y="5" width="18" height="16" rx="2" /><path d="M3 10h18M8 3v4M16 3v4" /></svg>
                    Due {p.due}{p.daysLeft ? ` · ${p.daysLeft} days left` : ""}
                  </div>
                ) : null}
              </div>
              <DropZone onFiles={handleDropFiles} note={dropNote} />
              <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", gap: 8 }}>
                <span style={{ padding: "6px 14px", borderRadius: 999, background: "#fff", border: "1px solid #D9E0EC", fontSize: 13, color: "#2A3350" }}>Portfolio avg <b style={{ fontWeight: 700 }}>{to10(portfolioAvg)}</b> · {projects.length} projects</span>
                <span style={{ display: "flex", gap: 6 }}>
                  {[["critical", "Action needed", "#FDE7E4", "#B42318"], ["warn", "Caution", "#FFF1D6", "#8A5300"], ["healthy", "Healthy", "#E1F4EC", "#0B6B53"]].map(([k, label, bg, fg]) => (
                    <span key={k} style={{ padding: "4px 10px", borderRadius: 999, background: bg, color: fg, fontSize: 12.5, fontWeight: 600 }}>{label} {projects.filter(x => x.status === k).length}</span>
                  ))}
                </span>
                {p.isSample && <span style={{ padding: "4px 12px", borderRadius: 999, background: "#fff", border: "1px dashed #B7C2D8", fontSize: 12.5, color: NX.sub }}>Sample data</span>}
              </div>
            </section>

            {/* KPI */}
            <section aria-label="Key metrics" style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(240px, 1fr))", gap: 10 }}>
              {kpis.map((k, i) => {
                const clickable = !!k.axis, open = axisOpen === k.axis;
                return (
                <div key={i} role={clickable ? "button" : undefined} tabIndex={clickable ? 0 : undefined} aria-pressed={clickable ? open : undefined} aria-label={clickable ? `${k.title} details` : undefined}
                  onClick={clickable ? () => setAxisOpen(open ? null : k.axis) : undefined}
                  onKeyDown={clickable ? (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); setAxisOpen(open ? null : k.axis); } } : undefined}
                  style={{ display: "flex", alignItems: "center", gap: 16, padding: "18px 20px", borderRadius: 22, background: `linear-gradient(90deg, ${k.pal.bg}, #ffffff 80%)`, border: open ? `1.5px solid ${AXIS[k.axis].color}` : `1px solid ${k.pal.bd}`, cursor: clickable ? "pointer" : "default", position: "relative", boxShadow: open ? "0 6px 18px rgba(13,21,48,0.08)" : "none" }}>
                  <div style={{ width: 48, height: 48, borderRadius: 15, background: k.pal.ic, color: k.pal.fg, display: "flex", alignItems: "center", justifyContent: "center", flex: "none" }}>
                    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{k.icon}</svg>
                  </div>
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontSize: 13.5, color: "#3F4A66", fontWeight: 500 }}>{k.title}</div>
                    <div style={{ display: "flex", alignItems: "baseline", gap: 6, flexWrap: "wrap" }}><span style={{ fontSize: 34, lineHeight: 1.15, fontWeight: 700 }}>{k.value}</span><span style={{ fontSize: 13, color: NX.sub }}>{k.suffix}</span></div>
                  </div>
                  {clickable && <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke={NX.weak} strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ marginLeft: "auto", flex: "none", transform: open ? "rotate(180deg)" : "none", transition: "transform 0.18s" }}><path d="M6 9l6 6 6-6" /></svg>}
                </div>
                );
              })}
            </section>

            {axisOpen === "S" && <AxisBlock axis="S" scores={p.static} items={[{ key: "schedule", label: "Schedule" }, { key: "tasks", label: "Task mgmt" }, { key: "risk", label: "Risks & issues" }]} />}
            {axisOpen === "D" && <AxisBlock axis="D" scores={p.dynamic} items={[{ key: "stakeholder", label: "Team structure" }, { key: "team", label: "Team health" }, { key: "decision", label: "Decisions" }]} />}

            {/* Gravity preview + right column */}
            <section style={{ display: "flex", flexWrap: "wrap", gap: 14, alignItems: "stretch" }}>
              <div style={{ ...card, flex: "1.9 1 560px", minWidth: 0, padding: "22px 24px 24px", display: "flex", flexDirection: "column", gap: 14 }}>
                <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
                  <div>
                    <h2 style={h2s}>Gravity View</h2>
                    <p style={{ margin: "2px 0 0", fontSize: 13.5, color: NX.sub }}>The project's semantic structure across five categories</p>
                  </div>
                  <button type="button" onClick={() => setActiveNavTab("Gravity")} style={{ display: "inline-flex", alignItems: "center", gap: 8, padding: "9px 16px", borderRadius: 999, background: NX.accent, color: "#fff", fontSize: 14, fontWeight: 600, border: "none", cursor: "pointer", fontFamily: "inherit" }}>
                    Open Gravity View
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M5 12h14M13 6l6 6-6 6" /></svg>
                  </button>
                </div>
                <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
                  {Object.keys(CAT_NEW).map(c => (
                    <span key={c} style={{ display: "inline-flex", alignItems: "center", gap: 8, padding: "6px 12px", borderRadius: 999, background: `color-mix(in srgb, ${CAT_NEW[c]} 18%, #ffffff)`, fontSize: 13, fontWeight: 500, color: "#2A3350" }}>
                      <i style={{ width: 10, height: 10, borderRadius: "50%", background: CAT_NEW[c] }} />{c}<b style={{ fontWeight: 600 }}>{gNodes.filter(n => n.category === c).length}</b>
                    </span>
                  ))}
                </div>
                <div style={{ position: "relative", flex: "1 1 auto", minHeight: 400, overflow: "hidden", borderRadius: 18, background: "#F5F8FC", border: `1px solid ${NX.line}`, display: "flex", alignItems: "center", justifyContent: "center", padding: 8 }}>
                  {gNodes.length > 1 ? (
                    <div style={{ width: "100%", maxWidth: 680 }}>
                      <ProjectGravityGraph key={p.id} nodes={gNodes} edges={gEdges} selectedNode={null} onSelectNode={() => setActiveNavTab("Gravity")} draggable={false} size="preview" />
                    </div>
                  ) : (
                    <div style={{ textAlign: "center", color: NX.weak, fontSize: 14, lineHeight: 1.7, padding: 24 }}>
                      <div style={{ fontSize: 15, fontWeight: 600, color: NX.sub, marginBottom: 4 }}>No data yet</div>
                      Drop meeting notes, schedules or a WBS above and the Gravity graph will start to grow.
                    </div>
                  )}
                  <div style={{ position: "absolute", left: 14, bottom: 14, padding: "6px 14px", borderRadius: 12, background: "#fff", border: `1px solid ${NX.line}`, boxShadow: "0 2px 8px rgba(13,21,48,0.08)", fontSize: 13, color: "#2A3350" }}>{gNodes.length} nodes · {gEdges.length} relations</div>
                </div>
              </div>

              <div style={{ flex: "1 1 340px", minWidth: 0, display: "flex", flexDirection: "column", gap: 14 }}>
                <div style={{ ...card, padding: "22px 24px 14px" }}>
                  <h2 style={{ ...h2s, marginBottom: 10 }}>Recent events</h2>
                  {(p.events || []).length === 0 && <div style={{ fontSize: 13.5, color: NX.weak, padding: "4px 0 8px" }}>No events yet.</div>}
                  {(p.events || []).map((e, i) => {
                    const dot = e.type === "critical" ? C.critical : e.type === "warn" ? C.warning : "#22A06B";
                    return (
                      <div key={i} style={{ display: "flex", gap: 12, padding: "11px 0", borderTop: `1px solid #E7ECF4` }}>
                        <span aria-hidden="true" style={{ width: 10, height: 10, borderRadius: "50%", background: dot, flex: "none", marginTop: 5 }} />
                        <div style={{ minWidth: 0 }}>
                          <div style={{ fontSize: 12, color: NX.weak }}>{e.date}</div>
                          <div style={{ fontSize: 14, color: "#2A3350", lineHeight: 1.5 }}>{e.text}</div>
                        </div>
                      </div>
                    );
                  })}
                </div>
                {selectedTask && taskEditBuf ? (
                  <div style={{ ...card, padding: "20px 22px", display: "flex", flexDirection: "column", gap: 12 }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                      <h2 style={{ ...h2s, flex: 1 }}>Task detail</h2>
                      <button onClick={() => { setSelectedTask(null); setTaskEditBuf(null); }} style={{ background: "none", border: "none", cursor: "pointer", color: NX.weak, fontSize: 16 }}>✕</button>
                    </div>
                    <div><div style={taskCap}>Task name</div><input value={taskEditBuf.name} onChange={e => setTaskEditBuf(b => ({ ...b, name: e.target.value }))} style={taskInput} /></div>
                    <div><div style={taskCap}>Assignee</div><input value={taskEditBuf.assignee} onChange={e => setTaskEditBuf(b => ({ ...b, assignee: e.target.value }))} style={taskInput} /></div>
                    <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
                      <div><div style={taskCap}>Start</div><input type="date" value={taskEditBuf.start} onChange={e => setTaskEditBuf(b => ({ ...b, start: e.target.value }))} style={{ ...taskInput, padding: "8px 6px", fontSize: 12 }} /></div>
                      <div><div style={taskCap}>End</div><input type="date" value={taskEditBuf.end} onChange={e => setTaskEditBuf(b => ({ ...b, end: e.target.value }))} style={{ ...taskInput, padding: "8px 6px", fontSize: 12 }} /></div>
                    </div>
                    <div>
                      <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 5 }}><div style={{ ...taskCap, marginBottom: 0 }}>Progress</div><span style={{ fontSize: 13, fontWeight: 700, color: NX.text }}>{taskEditBuf.progress}%</span></div>
                      <input type="range" min={0} max={100} value={taskEditBuf.progress} onChange={e => setTaskEditBuf(b => ({ ...b, progress: Number(e.target.value) }))} style={{ width: "100%", accentColor: NX.accent }} />
                    </div>
                    <div>
                      <div style={{ ...taskCap, marginBottom: 8 }}>Status</div>
                      <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                        {Object.entries(TASK_STATUS).map(([k, v]) => (
                          <button key={k} onClick={() => setTaskEditBuf(b => ({ ...b, status: k }))}
                            style={{ fontSize: 12, fontWeight: 600, padding: "5px 12px", borderRadius: 999, border: `1px solid ${taskEditBuf.status === k ? v.color : NX.line}`, background: taskEditBuf.status === k ? v.color : "#fff", color: taskEditBuf.status === k ? "#fff" : C.textMid, cursor: "pointer", fontFamily: "inherit" }}>{v.label}</button>
                        ))}
                      </div>
                    </div>
                    <button onClick={() => {
                      setProjects(ps => ps.map(proj => proj.id === p.id ? { ...proj, tasks: proj.tasks.map(t => t.id === taskEditBuf.id ? taskEditBuf : t) } : proj));
                      setSelected(s => ({ ...s, tasks: s.tasks.map(t => t.id === taskEditBuf.id ? taskEditBuf : t) }));
                      setSelectedTask(taskEditBuf);
                    }} style={{ width: "100%", padding: "10px 0", background: NX.accent, color: "#fff", border: "none", borderRadius: 999, fontSize: 14, fontWeight: 600, cursor: "pointer", fontFamily: "inherit" }}>Save</button>
                  </div>
                ) : (
                  <div style={{ ...card, padding: "22px 24px 14px" }}>
                    <div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between", gap: 12, marginBottom: 6 }}>
                      <h2 style={h2s}>Active alerts</h2>
                      <span style={{ fontSize: 13, color: NX.sub }}>{(p.alerts || []).length} items</span>
                    </div>
                    {(p.alerts || []).length === 0 && <div style={{ padding: "14px 0 8px", fontSize: 13.5, color: NX.weak }}>No alerts.</div>}
                    {(p.alerts || []).map((a, i) => {
                      const dot = a.level === "critical" ? C.critical : a.level === "warn" ? C.warning : "#22A06B";
                      const bb = a.level === "critical" ? ["#FDE7E4", "#B42318", "Critical"] : a.level === "warn" ? ["#FFF1D6", "#8A5300", "Warning"] : ["#E1F4EC", "#0B6B53", "Info"];
                      const ax = AXIS[a.axis];
                      return (
                        <div key={i} style={{ display: "flex", alignItems: "center", gap: 12, padding: "13px 0", borderTop: `1px solid #E7ECF4` }}>
                          <span aria-hidden="true" style={{ width: 10, height: 10, borderRadius: "50%", background: dot, flex: "none" }} />
                          <div style={{ flex: 1, minWidth: 0 }}>
                            <div style={{ fontSize: 14, fontWeight: 500, color: NX.text, lineHeight: 1.5 }}>{a.text}</div>
                            {ax && <div style={{ fontSize: 12, color: NX.weak, marginTop: 2 }}>{ax.label} axis</div>}
                          </div>
                          <span style={{ padding: "4px 12px", borderRadius: 999, background: bb[0], color: bb[1], fontSize: 12.5, fontWeight: 600, whiteSpace: "nowrap" }}>{bb[2]}</span>
                        </div>
                      );
                    })}
                  </div>
                )}
                <NextActionsCard project={p} gNodes={gNodes} cache={nextActCache} setCache={setNextActCache} />
              </div>
            </section>

            {/* Schedule */}
            <GanttView project={p} onTaskSelect={(task) => { setSelectedTask(task); setTaskEditBuf({ ...task }); }} selectedTaskId={selectedTask?.id} />
          </div>
        )}
      </main>

      <GhostSearch project={selected} visible={ghostOpen} onClose={() => { setGhostOpen(false); setGhostContext(null); }} onApplyData={(type, rows, tasks) => { setGhostApplyTarget({ type, rows, tasks }); if (type === "stakeholders") setActiveNavTab("Team"); if (type === "schedule") setActiveNavTab("Top"); }} onApplyGravity={handleGravityExtract} initialQuery={ghostContext} session={session} incoming={ghostIncoming} />
      <CreateProjectModal visible={createOpen} onClose={() => setCreateOpen(false)} onCreated={handleCreated} nextCode={nextCode} />

      {/* Ghost スライドイン通知スタック */}
      <div style={{ position: "fixed", right: 16, bottom: 24, zIndex: 299, display: "flex", flexDirection: "column-reverse", gap: 10, pointerEvents: "none", maxHeight: "calc(100vh / var(--ui-scale, 1) - 100px)", overflow: "visible" }}>
        {ghostPulses.map((pulse, i) => (
          <div key={pulse.id} style={{ pointerEvents: "auto", transform: `translateY(${i * -4}px)` }}>
            <GhostPulse
              pulse={pulse}
              onDismiss={id => setGhostPulses(prev => prev.filter(x => x.id !== id))}
              onExpand={pulse => {
                setGhostContext(pulse.text);
                setGhostOpen(true);
              }}
            />
          </div>
        ))}
      </div>
    </div>
  );
}
