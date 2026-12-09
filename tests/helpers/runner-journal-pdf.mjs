function streamObject(content, dictionary = "") {
  const bytes = Buffer.from(content);
  return Buffer.concat([Buffer.from(`<< ${dictionary} /Length ${bytes.length} >>\nstream\n`), bytes, Buffer.from("\nendstream")]);
}

export function pdfWithPageStreams(streams) {
  const page = (contents) => `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792]
    /Resources << /Font << /F1 3 0 R >> /XObject << /Im1 4 0 R >> >> /Contents ${contents} 0 R >>`;
  const kids = streams.map((_, index) => `${5 + index * 2} 0 R`).join(" ");
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Kids [${kids}] /Count ${streams.length} >>`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    streamObject([255, 0, 0], "/Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceRGB /BitsPerComponent 8"),
    ...streams.flatMap((stream, index) => [page(6 + index * 2), streamObject(stream)])
  ];
  const chunks = [Buffer.from("%PDF-1.7\n")];
  let offset = chunks[0].length;
  const xref = ["xref", `0 ${objects.length + 1}`, "0000000000 65535 f "];
  for (const [index, value] of objects.entries()) {
    xref.push(`${String(offset).padStart(10, "0")} 00000 n `);
    const object = Buffer.concat([Buffer.from(`${index + 1} 0 obj\n`), Buffer.from(value), Buffer.from("\nendobj\n")]);
    chunks.push(object);
    offset += object.length;
  }
  xref.push("trailer", `<< /Size ${objects.length + 1} /Root 1 0 R >>`, "startxref", String(offset), "%%EOF", "");
  return Buffer.concat([...chunks, Buffer.from(xref.join("\n"))]);
}

export function inventedPdf() {
  const image = "q 40 0 0 40 72 500 cm /Im1 Do Q";
  const lines = (day, body, top = 700) => `BT /F1 12 Tf 72 ${top} Td (Date: ${day} March 2019) Tj 0 -30 Td (${body}) Tj ET`;
  return pdfWithPageStreams([
    lines(3, "First invented note."), "", `${image}\n${lines(4, "The illustrated entry.")}`,
    `${lines(5, "Lower invented lines.", 140)}\nBT /F1 12 Tf 72 690 Td (Higher line read later.) Tj ET`, image
  ]);
}
