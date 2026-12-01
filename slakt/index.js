'use strict';

const ExcelJS = require('exceljs');
const path = require('path');
const fs = require('fs');

const XLSX_PATH = path.join(__dirname, '..', 'data', 'slakttrad', 'slaktrad_v2.xlsx');
const JSON_FULL_PATH = path.join(__dirname, '..', 'data', 'slakttrad', 'topola_full.json');
const JSON_PUBLIC_PATH = path.join(__dirname, '..', 'data', 'slakttrad', 'topola_public.json');

// ── Hjälpfunktioner ───────────────────────────────────────────

function parseYear(s) {
  if (!s) return null;
  const m = String(s).match(/\d{4}/);
  return m ? parseInt(m[0]) : null;
}

function harFormelinjektion(v) {
  return typeof v === 'string' && /^[=+\-@]/.test(v);
}

// ── Läsning av xlsx ───────────────────────────────────────────

async function lasXlsx(kallaEllerBuffer) {
  const wb = new ExcelJS.Workbook();
  if (Buffer.isBuffer(kallaEllerBuffer)) {
    await wb.xlsx.load(kallaEllerBuffer);
  } else {
    await wb.xlsx.readFile(kallaEllerBuffer);
  }

  const wsPers = wb.getWorksheet('Personer');
  const wsRel = wb.getWorksheet('Partnerskap');

  if (!wsPers) throw new Error('Arket "Personer" saknas i Excel-filen.');
  if (!wsRel) throw new Error('Arket "Partnerskap" saknas i Excel-filen.');

  function lasArk(ws) {
    const headers = [];
    ws.getRow(1).eachCell({ includeEmpty: true }, (cell, col) => {
      headers[col - 1] = cell.value ? String(cell.value).trim() : null;
    });
    const rader = [];
    for (let r = 2; r <= ws.rowCount; r++) {
      const row = ws.getRow(r);
      const obj = { _radnr: r };
      let harData = false;
      headers.forEach((h, i) => {
        if (!h) return;
        let v = row.getCell(i + 1).value;
        if (v && typeof v === 'object' && v.result !== undefined) v = v.result;
        if (typeof v === 'string') v = v.trim() || null;
        if (v !== null && v !== undefined) harData = true;
        obj[h] = v !== undefined ? v : null;
      });
      if (!harData) continue;
      rader.push(obj);
    }
    return rader;
  }

  return {
    personer: lasArk(wsPers),
    partnerskap: lasArk(wsRel)
  };
}

// ── Validering ────────────────────────────────────────────────

function valideraSlakt(personer, partnerskap) {
  const fel = [];

  // Kontrollera formelinjektion
  for (const p of personer) {
    for (const [k, v] of Object.entries(p)) {
      if (k.startsWith('_')) continue;
      if (harFormelinjektion(v)) {
        fel.push(`Person rad ${p._radnr}: Möjlig formelinjektion i kolumnen "${k}": ${String(v).slice(0, 30)}`);
      }
    }
  }
  for (const r of partnerskap) {
    for (const [k, v] of Object.entries(r)) {
      if (k.startsWith('_')) continue;
      if (harFormelinjektion(v)) {
        fel.push(`Partnerskap rad ${r._radnr}: Möjlig formelinjektion i kolumnen "${k}": ${String(v).slice(0, 30)}`);
      }
    }
  }

  // Dubbletter – person-ID
  const personIds = new Map();
  for (const p of personer) {
    if (!p.id) {
      fel.push(`Person rad ${p._radnr}: ID saknas.`);
      continue;
    }
    if (personIds.has(p.id)) {
      fel.push(`Person rad ${p._radnr}: Duplicerat ID "${p.id}" (första förekomst rad ${personIds.get(p.id)}).`);
    } else {
      personIds.set(p.id, p._radnr);
    }
  }

  // Dubbletter – partnerskap-ID
  const relIds = new Map();
  for (const r of partnerskap) {
    if (!r.id) {
      fel.push(`Partnerskap rad ${r._radnr}: ID saknas.`);
      continue;
    }
    if (relIds.has(r.id)) {
      fel.push(`Partnerskap rad ${r._radnr}: Duplicerat ID "${r.id}" (första förekomst rad ${relIds.get(r.id)}).`);
    } else {
      relIds.set(r.id, r._radnr);
    }
  }

  // far_id / mor_id-referenser
  for (const p of personer) {
    if (!p.id) continue;
    if (p.far_id && !personIds.has(p.far_id)) {
      fel.push(`Person rad ${p._radnr}: far_id "${p.far_id}" finns inte i Personarket.`);
    }
    if (p.mor_id && !personIds.has(p.mor_id)) {
      fel.push(`Person rad ${p._radnr}: mor_id "${p.mor_id}" finns inte i Personarket.`);
    }
    if (p.far_id && p.far_id === p.id) {
      fel.push(`Person rad ${p._radnr}: "${p.id}" är sin egen far.`);
    }
    if (p.mor_id && p.mor_id === p.id) {
      fel.push(`Person rad ${p._radnr}: "${p.id}" är sin egen mor.`);
    }
  }

  // Partnerskap-referenser (skippa platshållarader utan partners)
  for (const r of partnerskap) {
    if (!r.id) continue;
    if (!r.person_a && !r.person_b) continue; // platshållare – förväntas
    if (!r.person_a) {
      fel.push(`Partnerskap rad ${r._radnr}: person_a saknas (men person_b "${r.person_b}" är satt).`);
    } else if (!personIds.has(r.person_a)) {
      fel.push(`Partnerskap rad ${r._radnr}: person_a "${r.person_a}" finns inte i Personarket.`);
    }
    if (!r.person_b) {
      fel.push(`Partnerskap rad ${r._radnr}: person_b saknas (men person_a "${r.person_a}" är satt).`);
    } else if (!personIds.has(r.person_b)) {
      fel.push(`Partnerskap rad ${r._radnr}: person_b "${r.person_b}" finns inte i Personarket.`);
    }
  }

  // Datumlogik
  for (const p of personer) {
    if (!p.id) continue;
    const born = parseYear(p.född);
    const died = parseYear(p.död);
    if (born && died && died < born) {
      fel.push(`Person rad ${p._radnr} (${p.id}): Dödsår ${died} är före födelseår ${born}.`);
    }
    if (p.död && p.status === 'lever') {
      fel.push(`Person rad ${p._radnr} (${p.id}): Dödsår angivet men status är "lever".`);
    }
  }

  // Förälder yngre än barn
  const personMap = new Map(personer.map(p => [p.id, p]));
  for (const p of personer) {
    if (!p.id) continue;
    const barnFodd = parseYear(p.född);
    if (!barnFodd) continue;
    for (const foralderId of [p.far_id, p.mor_id]) {
      if (!foralderId) continue;
      const foralder = personMap.get(foralderId);
      if (!foralder) continue;
      const foralderFodd = parseYear(foralder.född);
      if (foralderFodd && foralderFodd > barnFodd) {
        fel.push(`Person rad ${p._radnr} (${p.id}): Föräldern "${foralderId}" (f. ${foralderFodd}) är yngre än barnet (f. ${barnFodd}).`);
      }
    }
  }

  return fel;
}

// ── Konvertering xlsx → topola JSON ──────────────────────────

function tillTopola(personer, partnerskap) {
  const personMap = {};
  const families = {};
  const familyByParents = {};
  let implNr = 0;

  // Bygger alla personobjekt
  for (const p of personer) {
    if (!p.id) continue;
    const ind = {
      id: p.id,
      _status: p.status || null,
      firstName: p.förnamn || '?',
      fams: []
    };
    if (p.efternamn) ind.lastName = p.efternamn;
    if (p.efternamn_vid_födsel) ind.maidenName = p.efternamn_vid_födsel;
    if (p.kön === 'K') ind.sex = 'F';
    else if (p.kön === 'M') ind.sex = 'M';

    const born = parseYear(p.född);
    if (born || p.född_plats) {
      ind.birth = {};
      if (born) ind.birth.date = { year: born };
      if (p.född_plats) ind.birth.place = p.född_plats;
    }

    if (p.status === 'avliden' || parseYear(p.död)) {
      const died = parseYear(p.död);
      ind.death = {};
      if (died) ind.death.date = { year: died };
      if (p.död_plats) ind.death.place = p.död_plats;
      if (p.status === 'avliden' && !died) ind.death.confirmed = true;
    }

    const notes = [];
    if (p.generation) notes.push(`Generation: ${p.generation}`);
    if (p.osäkerhet) notes.push(`Osäkerhet: ${p.osäkerhet}`);
    if (p.not) notes.push(p.not);
    if (p.källa) notes.push(`Källa: ${p.källa}`);
    if (notes.length) ind.notes = notes;

    personMap[p.id] = ind;
  }

  // Bygger familjer från partnerskap
  for (const r of partnerskap) {
    if (!r.id || !r.person_a || !r.person_b) continue;
    const pa = personMap[r.person_a];
    const pb = personMap[r.person_b];
    const fam = { id: r.id, children: [] };

    const sexA = pa?.sex;
    const sexB = pb?.sex;
    if (sexA === 'M') { fam.husb = r.person_a; fam.wife = r.person_b; }
    else if (sexA === 'F') { fam.wife = r.person_a; fam.husb = r.person_b; }
    else if (sexB === 'M') { fam.husb = r.person_b; fam.wife = r.person_a; }
    else if (sexB === 'F') { fam.wife = r.person_b; fam.husb = r.person_a; }
    else { fam.husb = r.person_a; fam.wife = r.person_b; }

    families[r.id] = fam;
    familyByParents[r.person_a + '+' + r.person_b] = r.id;
    familyByParents[r.person_b + '+' + r.person_a] = r.id;

    if (pa) pa.fams.push(r.id);
    if (pb) pb.fams.push(r.id);
  }

  // Lägger till barn i familjer
  for (const p of personer) {
    if (!p.id || (!p.far_id && !p.mor_id)) continue;
    const ind = personMap[p.id];
    if (!ind) continue;

    let famId = null;

    if (p.far_id && p.mor_id) {
      famId = familyByParents[p.far_id + '+' + p.mor_id];
      if (!famId) {
        implNr++;
        famId = `IMPL${implNr}`;
        const far = personMap[p.far_id];
        const mor = personMap[p.mor_id];
        families[famId] = {
          id: famId,
          husb: (far?.sex !== 'F') ? p.far_id : p.mor_id,
          wife: (far?.sex === 'F') ? p.far_id : p.mor_id,
          children: []
        };
        familyByParents[p.far_id + '+' + p.mor_id] = famId;
        familyByParents[p.mor_id + '+' + p.far_id] = famId;
        if (far) far.fams.push(famId);
        if (mor) mor.fams.push(famId);
      }
    } else if (p.far_id) {
      const key = 'SOLO_' + p.far_id;
      famId = familyByParents[key];
      if (!famId) {
        implNr++;
        famId = `IMPL${implNr}`;
        const far = personMap[p.far_id];
        const fam = { id: famId, children: [] };
        if (far?.sex === 'F') fam.wife = p.far_id;
        else fam.husb = p.far_id;
        families[famId] = fam;
        familyByParents[key] = famId;
        if (far) far.fams.push(famId);
      }
    } else if (p.mor_id) {
      const key = 'SOLO_' + p.mor_id;
      famId = familyByParents[key];
      if (!famId) {
        implNr++;
        famId = `IMPL${implNr}`;
        const mor = personMap[p.mor_id];
        const fam = { id: famId, children: [] };
        if (mor?.sex === 'M') fam.husb = p.mor_id;
        else fam.wife = p.mor_id;
        families[famId] = fam;
        familyByParents[key] = famId;
        if (mor) mor.fams.push(famId);
      }
    }

    if (famId) {
      ind.famc = famId;
      if (!families[famId].children.includes(p.id)) {
        families[famId].children.push(p.id);
      }
    }
  }

  // Rensa interna fält
  const indis = Object.values(personMap).map(({ _status, ...rest }) => rest);

  return {
    indis,
    fams: Object.values(families),
    levandeIds: new Set(
      Object.values(personMap)
        .filter(p => p._status === 'lever')
        .map(p => p.id)
    )
  };
}

// ── Filter: ersätt levande med "Levande" ──────────────────────

function filterLevande({ indis, fams, levandeIds }) {
  const filtreradeIndis = indis.map(ind => {
    if (!levandeIds.has(ind.id)) return ind;
    const minimal = { id: ind.id, firstName: 'Levande' };
    if (ind.famc) minimal.famc = ind.famc;
    if (ind.fams && ind.fams.length) minimal.fams = ind.fams;
    return minimal;
  });
  return { indis: filtreradeIndis, fams };
}

// ── Generera xlsx-buffer från json ────────────────────────────
// (används för publik export: läser in, filtrerar, skriver ut)

async function genereraPublikXlsx(buffer) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buffer);

  const wsPers = wb.getWorksheet('Personer');
  if (!wsPers) return buffer;

  // Bygg kolumnkarta
  const colMap = {};
  wsPers.getRow(1).eachCell({ includeEmpty: true }, (cell, col) => {
    if (cell.value) colMap[String(cell.value).trim()] = col;
  });

  // Hitta levande persons
  const levandeIds = new Set();
  for (let r = 2; r <= wsPers.rowCount; r++) {
    const id = wsPers.getRow(r).getCell(colMap['id'] || 1).value;
    const status = wsPers.getRow(r).getCell(colMap['status'] || 7).value;
    if (id && status === 'lever') levandeIds.add(String(id));
  }

  // Nollställ personuppgifter för levande
  const rensaKolumner = ['förnamn', 'efternamn', 'efternamn_vid_födsel', 'kön',
    'född', 'född_plats', 'död', 'död_plats', 'far_id', 'mor_id', 'osäkerhet', 'not', 'källa'];

  for (let r = 2; r <= wsPers.rowCount; r++) {
    const row = wsPers.getRow(r);
    const id = row.getCell(colMap['id'] || 1).value;
    if (!id || !levandeIds.has(String(id))) continue;

    for (const kol of rensaKolumner) {
      const colNr = colMap[kol];
      if (colNr) row.getCell(colNr).value = kol === 'förnamn' ? 'Levande' : null;
    }
    row.commit();
  }

  return wb.xlsx.writeBuffer();
}

// ── Läs kanonisk xlsx (från Supabase eller filsystemet) ───────

async function hamtaKanoniskXlsx(supabase) {
  if (supabase) {
    try {
      const { data, error } = await supabase
        .from('slakt_revisionslogg')
        .select('xlsx_base64')
        .order('id', { ascending: false })
        .limit(1)
        .single();
      if (!error && data?.xlsx_base64) {
        return Buffer.from(data.xlsx_base64, 'base64');
      }
    } catch (_) {}
  }
  // Fallback: statisk fil i repot
  return fs.readFileSync(XLSX_PATH);
}

// ── Läs topola JSON (från Supabase eller statisk fil) ────────

async function hamtaTopolaJson(typ, supabase) {
  if (supabase) {
    try {
      const { data, error } = await supabase
        .from('slakt_json')
        .select('data')
        .eq('typ', typ)
        .single();
      if (!error && data?.data) return data.data;
    } catch (_) {}
  }
  // Fallback: statisk fil
  const filPath = typ === 'full' ? JSON_FULL_PATH : JSON_PUBLIC_PATH;
  if (fs.existsSync(filPath)) {
    return JSON.parse(fs.readFileSync(filPath, 'utf8'));
  }
  return null;
}

// ── Spara topola JSON i Supabase ──────────────────────────────

async function sparaTopolaJson(fullData, publicData, supabase) {
  if (!supabase) return;
  try {
    await supabase.from('slakt_json').upsert([
      { typ: 'full', data: fullData, uppdaterad: new Date().toISOString() },
      { typ: 'public', data: publicData, uppdaterad: new Date().toISOString() }
    ]);
  } catch (err) {
    console.error('Fel vid sparande av topola JSON:', err?.message);
  }
}

// ── Exportera topola JSON till statiska filer (lokalt) ────────

function sparaTopolaStatiskt(fullData, publicData) {
  try {
    fs.writeFileSync(JSON_FULL_PATH, JSON.stringify(fullData, null, 2));
    fs.writeFileSync(JSON_PUBLIC_PATH, JSON.stringify(publicData, null, 2));
  } catch (_) {}
}

// ── Huvudfunktion: importera xlsx ─────────────────────────────

async function importeraXlsx(buffer, filnamn, supabase) {
  // Validera magic bytes (PK = zip/xlsx)
  if (buffer[0] !== 0x50 || buffer[1] !== 0x4B) {
    return { ok: false, fel: ['Filen verkar inte vara en giltig Excel-fil (saknar PK-header).'] };
  }

  const { personer, partnerskap } = await lasXlsx(buffer);
  const fel = valideraSlakt(personer, partnerskap);

  if (fel.length > 0) {
    return { ok: false, fel };
  }

  // Konvertera till topola
  const { indis, fams, levandeIds } = tillTopola(personer, partnerskap);
  const fullData = { indis, fams };
  const publicData = filterLevande({ indis, fams, levandeIds });

  // Försök spara statiskt (fungerar lokalt, ej på Vercel)
  sparaTopolaStatiskt(fullData, publicData);

  // Spara i Supabase (krävs i produktion)
  if (supabase) {
    // Hämta tidigare statistik
    let forePersioner = 0;
    let foreRelationer = 0;
    const tidligareJson = await hamtaTopolaJson('full', supabase);
    if (tidligareJson) {
      forePersioner = tidligareJson.indis?.length || 0;
      foreRelationer = tidligareJson.fams?.length || 0;
    }

    const { error: logErr } = await supabase.from('slakt_revisionslogg').insert({
      filnamn: filnamn || 'slaktrad.xlsx',
      antal_personer: indis.length,
      antal_relationer: fams.length,
      xlsx_base64: buffer.toString('base64')
    });
    if (logErr) {
      return { ok: false, fel: [`Databasfel (slakt_revisionslogg): ${logErr.message} — kontrollera att tabellen finns i Supabase.`] };
    }

    const { error: jsonErr } = await supabase.from('slakt_json').upsert([
      { typ: 'full',   data: fullData,   uppdaterad: new Date().toISOString() },
      { typ: 'public', data: publicData, uppdaterad: new Date().toISOString() }
    ], { onConflict: 'typ' });
    if (jsonErr) {
      return { ok: false, fel: [`Databasfel (slakt_json): ${jsonErr.message} — kontrollera att tabellen finns i Supabase.`] };
    }

    return {
      ok: true,
      fore: { personer: forePersioner, relationer: foreRelationer },
      efter: { personer: indis.length, relationer: fams.length }
    };
  }

  // Lokalt (ingen Supabase): statiska filer skrivna ovan
  return {
    ok: true,
    fore: { personer: 0, relationer: 0 },
    efter: { personer: indis.length, relationer: fams.length }
  };
}

// ── Konvertera och returnera initialt JSON från statisk xlsx ─

async function initieraJsonFranXlsx() {
  const { personer, partnerskap } = await lasXlsx(XLSX_PATH);
  const { indis, fams, levandeIds } = tillTopola(personer, partnerskap);
  const fullData = { indis, fams };
  const publicData = filterLevande({ indis, fams, levandeIds });
  sparaTopolaStatiskt(fullData, publicData);
  return { fullData, publicData };
}

module.exports = {
  lasXlsx,
  valideraSlakt,
  tillTopola,
  filterLevande,
  genereraPublikXlsx,
  hamtaKanoniskXlsx,
  hamtaTopolaJson,
  importeraXlsx,
  initieraJsonFranXlsx
};
