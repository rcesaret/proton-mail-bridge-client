import assert from "node:assert/strict";
import test from "node:test";
import { compareWindows, createMetadataIndex, extractActions, validateWindow } from "../src/analysis.mjs";
import { fixture, message } from "../src/mailbox.mjs";
import { createSession } from "../src/session.mjs";

test("invalid comparison dates do not trigger a scan or spend session capacity", t => {
  const session = createSession({ profile: "lab" });
  t.after(() => session.close());
  const status = () => session.call("mail_status");
  const before = status();
  for (const currentStart of ["2026-02-29", "2026-02-30", "0001-01-01", "9999-12-31"]) {
    assert.throws(() => validateWindow({ currentStart }));
    assert.throws(() => session.call("mail_analyze", { currentStart }));
    assert.deepEqual(status(), before);
  }
});

test("a complete scan cannot establish a weekly decline before the week ends", t => {
  for (const [asOf, elapsed] of [
    ["2026-01-19T06:00:00Z", false],
    ["2026-01-26T05:59:59.999Z", false],
    ["2026-01-26T06:00:00Z", true],
  ]) {
    const session = createSession({ profile: "lab", now: () => Date.parse(asOf) });
    t.after(() => session.close());
    const { comparison: r } = session.call("mail_analyze", { currentStart: "2026-01-19" });
    assert.equal(r.coverage.scanComplete, true);
    assert.equal(r.coverage.elapsed, elapsed);
    assert.equal(r.complete, elapsed);
    assert.equal(Date.parse(r.coverage.asOf), Date.parse(asOf));
    assert.equal(r.prior.total, 5);
    assert.ok(r.current.daily.every(d => d.total === (elapsed ? 0 : null)));
    assert.deepEqual(r.trend, elapsed ? { delta: -5, percentChange: -100 } : null);
  }
});

test("Chicago comparison end uses the local midnight after each DST transition", () => {
  for (const [currentStart, end] of [
    ["2026-03-08", "2026-03-09T05:00:00Z"],
    ["2026-11-01", "2026-11-02T06:00:00Z"],
  ]) {
    const check = (asOf, complete = true) => compareWindows([], { currentStart, days: 1, asOf, complete });
    assert.equal(check(new Date(Date.parse(end) - 1).toISOString()).complete, false);
    assert.equal(check(end).complete, true);
    assert.equal(check(end, false).trend, null);
    for (const bad of ["2026-01-01", "2026-02-30T08:00:00Z", "2026-01-01T00:00:00"]) {
      assert.throws(() => check(bad));
    }
  }
});

test("direct and opt-in history queries agree on canonical accents, case, whitespace and code points", t => {
  const glyph = "\u{1f4e8}";
  const box = fixture([message(1, { from: "José", subject: "Me\u0301xico " + glyph.repeat(128) })]);
  const session = createSession({ profile: "lab", index: true, box });
  t.after(() => session.close());
  for (const query of ["  MÉXICO ", "me\u0301xico", glyph.repeat(128)]) {
    const { rows } = session.call("mail_list", { subjectContains: query });
    assert.equal(rows.length, 1);
    const cached = session.call("mail_history", { query });
    assert.equal(cached.totalMatches, 1);
    assert.equal(cached.rows[0].handle, rows[0].handle);
    assert.equal(cached.complete, false);
  }
  assert.equal(session.call("mail_history", { query: "jose\u0301" }).totalMatches, 1);
  assert.equal(session.call("mail_history", { query: "Mexico" }).totalMatches, 0);
  const index = createMetadataIndex({ enabled: true });
  t.after(() => index.close());
  for (const term of [" ", glyph.repeat(129), "\ud800"]) assert.throws(() => index.search(term));
});

test("resolve only the affected sentence and resume after a clearly marked quote block", () => {
  for (const [intro, request] of [
    ["No need to call.", "Please sign today."],
    ["No hace falta responder.", "Por favor confirma mañana."],
  ]) {
    const text = "📬 " + intro + "  " + request + "\r\nOn Monday, Sam wrote:\r\n> Please pay now.\r\n\r\n" + request;
    const { actions, deadlines, context } = extractActions({ handle: "h", text });
    assert.equal(context.resolvedLines, 1);
    assert.equal(context.quotedLines, 2);
    assert.deepEqual(actions.map(x => x.start), [text.indexOf(request), text.lastIndexOf(request)]);
    assert.deepEqual(actions.map(x => x.quote), [request, request]);
    assert.deepEqual(actions, deadlines);
  }
  const forwarded = "--- Original Message ---\n> Old request.\n\nPlease sign today.";
  assert.equal(extractActions({ handle: "h", text: forwarded }).actions.length, 0);
});

// Label order: language, active request to recipient, time limit on an obligation,
// invented email text. Both sets are now regressions, not a validation sample.
const auditCases = [
 ['en',1,1,'Please confirm the agenda by Friday.'],
 ['en',1,1,'Could you sign this by February 29, 2028?'],
 ['en',0,1,'Deadline: January 23, 2026.'],
 ['en',1,0,'Kindly review the report.'],
 ['en',0,0,'> Please send it by Friday.'],
 ['en',0,0,'No further action is required.'],
 ['en',1,1,'No need to call. Please send the invoice by Friday.'],
 ['en',1,0,'I ask that you approve the budget.'],
 ['en',0,0,'I will follow up with them next week.'],
 ['en',1,0,'Please review the report dated January 23, 2026.'],
 ['en',0,0,'The report was written by a team of 12.'],
 ['en',0,0,'Please note that the office is closed tomorrow.'],
 ['es',1,1,'Por favor confirma la agenda antes del viernes.'],
 ['es',1,1,'¿Podrías firmar antes del 29 de febrero de 2028?'],
 ['es',0,1,'Fecha límite: 23 de enero de 2026.'],
 ['es',1,0,'Revisa el informe.'],
 ['es',0,0,'El lunes, Elena escribió:\n> Por favor envía el informe para mañana.'],
 ['es',0,0,'Ya lo envié.'],
 ['es',1,1,'No es necesario llamar. Por favor envía el informe antes del viernes.'],
 ['es',1,0,'Te ruego que apruebes el presupuesto.'],
 ['es',0,0,'Yo haré el seguimiento la próxima semana.'],
 ['es',1,0,'Por favor revisa el informe fechado el 23 de enero de 2026.'],
 ['es',0,0,'Este informe es para 12 personas.'],
 ['es',0,0,'Por favor ten en cuenta que la oficina estará cerrada mañana.']
];
const additionalCases = [
  ["en",1,1,"Could you send the revised floor plan by noon tomorrow? The movers need a copy."],
  ["es",0,0,"Confirmo que recibimos el depósito el martes. Gracias por el comprobante."],
  ["es",1,0,"¿Me podrías indicar en cuál de las dos sedes se imparte el taller?"],
  ["en",0,0,"I'll call the supplier on Friday and let you know what they say."],
  ["en",0,1,"The final installment on your account is due on March 18."],
  ["es",1,1,"Por favor, devuelve las llaves de la sala antes de las cinco de hoy."],
  ["en",1,0,"Please add Maya to the shared calendar. She just joined the team."],
  ["es",0,1,"El plazo para presentar tu informe de gastos vence el 14 de abril."],
  ["es",0,0,"La biblioteca abrirá a las diez el sábado por las obras en la entrada."],
  ["en",1,1,"I need your approval on the estimate no later than 4 pm on Wednesday."],
  ["es",1,0,"Buenos días, envíame una copia de la factura del 2 de mayo, por favor."],
  ["en",0,0,"Thanks for checking the figures. The totals match our records now."],
  ["en",1,0,"Can you check whether the notes from Monday's meeting are on the drive?"],
  ["es",1,1,"¿Puedes confirmar cuántos invitados vendrán a más tardar el jueves?"],
  ["en",0,0,"The registration desk will be open from 9 to 11 tomorrow morning."],
  ["es",0,0,"Mañana te mando la lista completa de proveedores. Ya tengo casi todos los datos."],
  ["en",1,1,"Upload your signed release before 10 a.m. on June 6 so we can process it."],
  ["es",0,1,"La fecha límite para renovar su permiso es el 30 de septiembre."],
  ["en",0,1,"You have until the end of the month to complete the mandatory training."],
  ["es",1,0,"Nos falta tu talla para el uniforme. ¿Nos la pasas por aquí?"],
  ["es",1,1,"Necesito que me mandes los cambios al contrato en las próximas 48 horas."],
  ["en",1,0,"Would you mind resending the attachment? The version I got won't open."],
  ["es",0,0,"Ya resolvimos el problema de acceso. No hace falta que cambies la contraseña."],
  ["en",0,0,"We no longer need the draft we asked for yesterday. The project is on hold."]
];

for (const [name, cases] of [["audit", auditCases], ["additional", additionalCases]]) {
  test(name + " bilingual challenge cases retain accurate evidence and distinguish obligations", () => {
    assert.equal(cases.length, 24);
    for (const [lang, request, deadline, text] of cases) {
      const result = extractActions({ handle: "test", text });
      assert.equal(result.untrusted, true);
      assert.equal(result.handle, "test");
      assert.equal(Number(result.actions.length > 0), request, lang + " request in " + text);
      assert.equal(Number(result.deadlines.length > 0), deadline, lang + " deadline in " + text);
      for (const { quote, start, end } of [...result.actions, ...result.deadlines, ...result.highlights]) {
        assert.ok(start >= 0 && end > start && end <= text.length);
        assert.equal(text.slice(start, end), quote);
      }
    }
  });
}
