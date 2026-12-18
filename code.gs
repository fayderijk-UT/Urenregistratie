// ============================================================================
// Urenregistratie - Google Apps Script (gekoppeld aan de spreadsheet)
//
// Werking:
//  - Elke registratie komt in het blad "Overzicht" (het logboek, bron van alle data).
//  - Uit het logboek wordt per medewerker per loonperiode automatisch een blad
//    opgebouwd, bijv. "Fay_december_2026", met alleen de kolommen voor de
//    loonadministratie en onderaan het totaal aantal uren en de totale
//    reiskostenvergoeding.
//  - Loonperiode = 19e t/m 18e. Vanaf de 19e telt de datum mee voor de volgende maand.
//    19 november t/m 18 december  -> "<naam>_december_2026"
// ============================================================================

const LOG_SHEET = "Overzicht";     // logboek met alle registraties
const PERIODE_START_DAG = 19;      // vanaf deze dag hoort de datum bij de volgende maand
const MAANDEN = [
  "januari", "februari", "maart", "april", "mei", "juni",
  "juli", "augustus", "september", "oktober", "november", "december"
];

const LOG_HEADERS = [
  "Submission ID", "Medewerker", "Datum", "Begintijd", "Eindtijd", "Pauze minuten",
  "Gewerkte minuten", "Gewerkte uren", "Reiskosten type", "Aantal KM",
  "Vergoeding per KM", "Totale vergoeding", "Toelichting", "Timestamp", "Loonperiode"
];

// Kolommen in het blad per medewerker (alleen wat de loonadministratie nodig heeft)
const MONTH_HEADERS = [
  "Datum", "Begintijd", "Eindtijd", "Pauze minuten", "Gewerkte uren",
  "Reiskosten", "Reiskosten vergoeding", "Toelichting"
];

// ----------------------------------------------------------------------------
// Ontvangen van een registratie
// ----------------------------------------------------------------------------
function doPost(e) {
  if (!e || !e.postData || !e.postData.contents) {
    return jsonOut({ status: 'error', message: 'No data' });
  }

  const lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) {
    return jsonOut({ status: 'error', message: 'Server is bezig, probeer het zo opnieuw' });
  }

  try {
    let data;
    try {
      data = JSON.parse(e.postData.contents);
    } catch (parseError) {
      throw new Error('Ongeldige gegevens ontvangen');
    }

    const rec = validateAndNormalize(data);
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const logSheet = getOrCreateLogSheet(ss);

    // Anti-duplicate check op Submission ID
    const lastRow = logSheet.getLastRow();
    if (lastRow >= 2) {
      const ids = logSheet.getRange(2, 1, lastRow - 1, 1).getValues();
      for (let i = 0; i < ids.length; i++) {
        if (String(ids[i][0]) === rec.submissionId) {
          // Staat al in het logboek. Bouw het blad toch opnieuw op: een eerdere poging kan
          // halverwege zijn mislukt (regel is dan wel opgeslagen, het blad niet bijgewerkt).
          rebuildMonthSheet(ss, rec.naam, rec.periodeKey);
          SpreadsheetApp.flush();
          return jsonOut({ status: 'success', duplicate: true });
        }
      }
    }

    appendLogRow(logSheet, rec);
    SpreadsheetApp.flush();

    // Blad van deze medewerker voor deze loonperiode opnieuw opbouwen vanuit het logboek
    rebuildMonthSheet(ss, rec.naam, rec.periodeKey);
    SpreadsheetApp.flush();

    return jsonOut({ status: 'success' });
  } catch (error) {
    return jsonOut({ status: 'error', message: error.message || error.toString() });
  } finally {
    lock.releaseLock();
  }
}

function jsonOut(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

// ----------------------------------------------------------------------------
// Validatie: de server rekent zelf alles na en vertrouwt de berekeningen
// van de app niet.
// ----------------------------------------------------------------------------
function validateAndNormalize(data) {
  if (!data || !data.submissionId || !data.naam || !data.datum) {
    throw new Error('Verplichte velden ontbreken (submissionId, naam of datum)');
  }

  const naam = cleanText(data.naam);
  if (!naam) throw new Error('Naam is leeg');

  const datum = String(data.datum).trim();
  const dm = /^(\d{4})-(\d{2})-(\d{2})$/.exec(datum);
  if (!dm) throw new Error('Ongeldige datum: ' + datum);
  const y = parseInt(dm[1], 10), m = parseInt(dm[2], 10), d = parseInt(dm[3], 10);
  const check = new Date(Date.UTC(y, m - 1, d));
  if (check.getUTCFullYear() !== y || check.getUTCMonth() !== m - 1 || check.getUTCDate() !== d) {
    throw new Error('Ongeldige datum: ' + datum);
  }

  const begintijd = String(data.begintijd || '').trim();
  const eindtijd = String(data.eindtijd || '').trim();
  const timeRe = /^([01]\d|2[0-3]):([0-5]\d)$/;
  if (!timeRe.test(begintijd) || !timeRe.test(eindtijd)) {
    throw new Error('Ongeldige begin- of eindtijd');
  }

  const pauze = toNumber(data.pauzeMinuten);
  if (pauze < 0) throw new Error('Pauze mag niet negatief zijn');

  const gewerkteMinuten = toMinutes(eindtijd) - toMinutes(begintijd) - pauze;
  if (gewerkteMinuten <= 0) {
    throw new Error('Gewerkte tijd is nul of negatief (controleer begintijd, eindtijd en pauze)');
  }

  const km = toNumber(data.aantalKM);
  const perKm = toNumber(data.vergoedingPerKM);
  if (km < 0 || perKm < 0) throw new Error('KM en vergoeding per KM mogen niet negatief zijn');

  const periode = getLoonperiode(y, m, d);

  return {
    submissionId: String(data.submissionId).trim(),
    naam: naam,
    datum: datum,
    begintijd: begintijd,
    eindtijd: eindtijd,
    pauzeMinuten: pauze,
    gewerkteMinuten: gewerkteMinuten,
    gewerkteUren: round2(gewerkteMinuten / 60),
    reiskostenType: cleanText(data.reiskostenType),
    aantalKM: km,
    vergoedingPerKM: perKm,
    berekendeVergoeding: round2(km * perKm),
    toelichting: cleanText(data.toelichting),
    timestamp: cleanText(data.timestamp),
    periodeKey: periode.key,
    periodeLabel: periode.label
  };
}

// Bepaal loonperiode (19e t/m 18e). month is 1-12.
// Voorbeelden: 2026-11-19 -> december 2026; 2026-12-18 -> december 2026;
//              2026-12-19 -> januari 2027.
function getLoonperiode(year, month, day) {
  let jaar = year;
  let maandIdx = month - 1; // 0-11
  if (day >= PERIODE_START_DAG) {
    maandIdx += 1;
    if (maandIdx > 11) {
      maandIdx = 0;
      jaar += 1;
    }
  }
  return {
    jaar: jaar,
    maandIdx: maandIdx,
    key: jaar + '-' + pad2(maandIdx + 1),
    label: MAANDEN[maandIdx] + ' ' + jaar
  };
}

// Bladnaam: "<naam>_<maand>_<jaar>", bijv. "Fay_december_2026"
function getMonthSheetName(naam, periodeKey) {
  const parts = periodeKey.split('-');
  const veilig = naam.replace(/[\[\]*?:\/\\']/g, '').replace(/\s+/g, ' ').trim() || 'onbekend';
  return (veilig.substring(0, 60) + '_' + MAANDEN[parseInt(parts[1], 10) - 1] + '_' + parts[0]);
}

// ----------------------------------------------------------------------------
// Logboek ("Overzicht")
// ----------------------------------------------------------------------------
function getOrCreateLogSheet(ss) {
  let sheet = ss.getSheetByName(LOG_SHEET);
  if (!sheet) sheet = ss.insertSheet(LOG_SHEET);
  const first = sheet.getRange(1, 1, 1, LOG_HEADERS.length).getValues()[0];
  let needHeader = false;
  for (let i = 0; i < LOG_HEADERS.length; i++) {
    if (first[i] !== LOG_HEADERS[i]) { needHeader = true; break; }
  }
  if (needHeader) {
    sheet.getRange(1, 1, 1, LOG_HEADERS.length).setValues([LOG_HEADERS]).setFontWeight("bold");
  }
  if (sheet.getFrozenRows() < 1) sheet.setFrozenRows(1);
  protectSheet(sheet, "Logboek van de urenregistratie-app. Niet handmatig sorteren; maandbladen worden hieruit opgebouwd.");
  return sheet;
}

function appendLogRow(sheet, rec) {
  const row = [
    rec.submissionId, rec.naam, rec.datum, rec.begintijd, rec.eindtijd,
    rec.pauzeMinuten, rec.gewerkteMinuten, rec.gewerkteUren, rec.reiskostenType,
    rec.aantalKM, rec.vergoedingPerKM, rec.berekendeVergoeding,
    rec.toelichting, rec.timestamp, rec.periodeLabel
  ];
  const nextRow = sheet.getLastRow() + 1;
  const range = sheet.getRange(nextRow, 1, 1, row.length);
  range.setNumberFormats([row.map(function (v) {
    return typeof v === 'number' ? (Number.isInteger(v) ? '0' : '0.00') : '@';
  })]);
  range.setValues([row.map(sanitizeValue)]);
}

// Leest alle regels uit het logboek als objecten.
function readLog(ss) {
  const sheet = ss.getSheetByName(LOG_SHEET);
  if (!sheet || sheet.getLastRow() < 2) return [];
  const tz = ss.getSpreadsheetTimeZone();
  const values = sheet.getRange(2, 1, sheet.getLastRow() - 1, LOG_HEADERS.length).getValues();
  const out = [];
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (v[0] === "" || v[0] === null) continue;
    const datum = toIsoDate(v[2], tz);
    const dm = /^(\d{4})-(\d{2})-(\d{2})$/.exec(datum);
    if (!dm) continue;
    const periode = getLoonperiode(parseInt(dm[1], 10), parseInt(dm[2], 10), parseInt(dm[3], 10));
    out.push({
      submissionId: String(v[0]),
      naam: String(v[1]),
      datum: datum,
      begintijd: toTimeText(v[3], tz),
      eindtijd: toTimeText(v[4], tz),
      pauzeMinuten: toNumber(v[5]),
      gewerkteMinuten: toNumber(v[6]),
      reiskostenType: String(v[8]),
      aantalKM: toNumber(v[9]),
      vergoedingPerKM: toNumber(v[10]),
      berekendeVergoeding: toNumber(v[11]),
      toelichting: String(v[12]),
      periodeKey: periode.key
    });
  }
  return out;
}

// ----------------------------------------------------------------------------
// Blad per medewerker per loonperiode opbouwen
// ----------------------------------------------------------------------------
function rebuildMonthSheet(ss, naam, periodeKey) {
  const records = readLog(ss).filter(function (r) {
    return r.periodeKey === periodeKey && r.naam === naam;
  });
  if (records.length === 0) return;

  records.sort(function (a, b) {
    return compareStr(a.datum, b.datum) || compareStr(a.begintijd, b.begintijd);
  });

  const name = getMonthSheetName(naam, periodeKey);
  let sheet = ss.getSheetByName(name);
  const isNew = !sheet;
  if (!sheet) sheet = ss.insertSheet(name);

  // Alles leegmaken (inhoud + opmaak) en opnieuw schrijven
  sheet.clear();

  const nCols = MONTH_HEADERS.length;
  const FIRST_DATA_ROW = 3;                     // rij 1 = kop, rij 2 = "Uren <naam>"
  const lastDataRow = FIRST_DATA_ROW + records.length - 1;
  const totalRow = lastDataRow + 2;             // één lege rij ertussen

  const rows = [];
  rows.push(MONTH_HEADERS.slice());
  rows.push(['Uren ' + cleanText(naam)].concat(new Array(nCols - 1).fill('')));

  records.forEach(function (r) {
    const dm = /^(\d{4})-(\d{2})-(\d{2})$/.exec(r.datum);
    const y = parseInt(dm[1], 10), m = parseInt(dm[2], 10), d = parseInt(dm[3], 10);
    // Datum als serienummer (dagen sinds 30-12-1899): onafhankelijk van tijdzone en taal.
    const serial = Math.round(Date.UTC(y, m - 1, d) / 86400000) + 25569;
    rows.push([
      serial,
      r.begintijd,
      r.eindtijd,
      r.pauzeMinuten,
      round2(r.gewerkteMinuten / 60),
      sanitizeValue(r.reiskostenType),
      r.berekendeVergoeding,
      sanitizeValue(r.toelichting)
    ]);
  });

  rows.push(new Array(nCols).fill(''));         // lege rij
  rows.push(new Array(nCols).fill(''));         // totaalrij (formules hieronder)

  // Alle waarden in één keer. Teksten die met = + - @ beginnen zijn al met ' voorafgegaan (sanitizeValue).
  sheet.getRange(1, 1, rows.length, nCols).setValues(rows);

  // Totalen: enige formules in het blad. Bewust zonder scheidingsteken (geen komma/puntkomma),
  // zodat ze in elke taalinstelling van de spreadsheet werken.
  sheet.getRange(totalRow, 5).setFormula('=SUM(E' + FIRST_DATA_ROW + ':E' + lastDataRow + ')');
  sheet.getRange(totalRow, 7).setFormula('=SUM(G' + FIRST_DATA_ROW + ':G' + lastDataRow + ')');

  // Opmaak
  sheet.getRange(1, 1, 1, nCols).setFontWeight('bold');
  sheet.setFrozenRows(1);
  sheet.getRange(2, 1).setFontWeight('normal');
  sheet.getRange(FIRST_DATA_ROW, 1, records.length, 1).setNumberFormat('yyyy-mm-dd');
  sheet.getRange(FIRST_DATA_ROW, 2, records.length, 2).setNumberFormat('HH:mm');   // begin- en eindtijd als 08:30
  sheet.getRange(FIRST_DATA_ROW, 5, records.length, 1).setNumberFormat('0.00');
  sheet.getRange(FIRST_DATA_ROW, 7, records.length, 1).setNumberFormat('"€"#,##0.00');
  sheet.getRange(FIRST_DATA_ROW, 8, records.length, 1).setWrap(true);   // toelichting onder elkaar
  sheet.getRange(totalRow, 5).setNumberFormat('"totaal: "0.00" uur"').setFontWeight('bold');
  sheet.getRange(totalRow, 7).setNumberFormat('"€"#,##0.00').setFontWeight('bold');
  sheet.autoResizeColumns(1, nCols - 1);
  for (let c = 1; c < nCols; c++) {
    sheet.setColumnWidth(c, Math.max(sheet.getColumnWidth(c) + 16, c === 1 ? 110 : 60));
  }
  sheet.setColumnWidth(nCols, 420);

  protectSheet(sheet, "Wordt automatisch opgebouwd uit het blad Overzicht. Niet handmatig bewerken.");
  if (isNew) {
    try {
      orderMonthSheets(ss);
    } catch (e) {
      console.error('Bladen ordenen mislukt (alleen volgorde): ' + e);
    }
  }
}

// Zet de bladen per medewerker in chronologische volgorde achter het logboek.
function orderMonthSheets(ss) {
  const re = new RegExp('^(.+)_(' + MAANDEN.join('|') + ')_(\\d{4})$');
  const sheets = ss.getSheets().filter(function (s) { return re.test(s.getName()); });
  sheets.sort(function (a, b) {
    const ma = re.exec(a.getName()), mb = re.exec(b.getName());
    return (parseInt(ma[3], 10) - parseInt(mb[3], 10)) ||
           (MAANDEN.indexOf(ma[2]) - MAANDEN.indexOf(mb[2])) ||
           compareStr(ma[1].toLowerCase(), mb[1].toLowerCase());
  });
  // Volgorde: Overzicht eerst, daarna de bladen per medewerker op maand; overige bladen erachter.
  let pos = 1;
  const log = ss.getSheetByName(LOG_SHEET);
  if (log) {
    ss.setActiveSheet(log);
    ss.moveActiveSheet(pos);
    pos++;
  }
  sheets.forEach(function (s) {
    ss.setActiveSheet(s);
    ss.moveActiveSheet(pos);
    pos++;
  });
}

// Handmatig te starten (menu): alle bladen opnieuw opbouwen uit het logboek.
// Handig na het corrigeren van een regel in het blad "Overzicht".
function herbouwAlleMaandbladen() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(30000)) {
    throw new Error('Server is bezig, probeer het zo opnieuw');
  }
  try {
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const combos = {};
    readLog(ss).forEach(function (r) {
      combos[r.periodeKey + '\u0000' + r.naam] = { key: r.periodeKey, naam: r.naam };
    });
    Object.keys(combos).sort().forEach(function (k) {
      rebuildMonthSheet(ss, combos[k].naam, combos[k].key);
    });
    SpreadsheetApp.flush();
  } finally {
    lock.releaseLock();
  }
}

function onOpen() {
  SpreadsheetApp.getUi()
    .createMenu('Urenregistratie')
    .addItem('Bladen opnieuw opbouwen', 'herbouwAlleMaandbladen')
    .addToUi();
}

// ----------------------------------------------------------------------------
// Hulpfuncties
// ----------------------------------------------------------------------------
function protectSheet(sheet, description) {
  if (sheet.getProtections(SpreadsheetApp.ProtectionType.SHEET).length === 0) {
    sheet.protect().setDescription(description).setWarningOnly(true);
  }
}

// Verwijdert regeleinden en voorkomt dat tekst als formule wordt gelezen.
function sanitizeValue(value) {
  if (value === null || value === undefined) return "";
  if (typeof value === "number") return value;
  const str = String(value).replace(/[\r\n]+/g, " ").trim();
  return /^[=+\-@]/.test(str) ? "'" + str : str;
}

function cleanText(value) {
  if (value === null || value === undefined) return "";
  return String(value).replace(/[\r\n]+/g, " ").trim();
}

function toNumber(value) {
  const n = parseFloat(value);
  return isNaN(n) ? 0 : n;
}

function toMinutes(hhmm) {
  const p = hhmm.split(':');
  return parseInt(p[0], 10) * 60 + parseInt(p[1], 10);
}

function round2(n) {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

function pad2(n) {
  return (n < 10 ? '0' : '') + n;
}

function compareStr(a, b) {
  return a < b ? -1 : (a > b ? 1 : 0);
}

function toIsoDate(v, tz) {
  if (Object.prototype.toString.call(v) === '[object Date]') {
    return Utilities.formatDate(v, tz, 'yyyy-MM-dd');
  }
  return String(v).trim();
}

function toTimeText(v, tz) {
  if (Object.prototype.toString.call(v) === '[object Date]') {
    return Utilities.formatDate(v, tz, 'HH:mm');
  }
  return String(v).trim();
}
