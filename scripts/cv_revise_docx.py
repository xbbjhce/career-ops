#!/usr/bin/env python3
"""Copy or make exact text replacements in the verified authoritative DOCX.

Uses only Python's standard library. All package parts other than
word/document.xml are copied unchanged; the original DOCX is never modified.
"""
import argparse
import hashlib
import io
import json
import os
import re
import subprocess
import sys
import tempfile
import zipfile
import copy
from xml.sax.saxutils import escape
from pathlib import Path
from xml.etree import ElementTree as ET

W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
NS = {"w": W}
REVISION_TAGS = set("""
ins del moveFrom moveTo moveFromRangeStart moveFromRangeEnd moveToRangeStart
moveToRangeEnd customXmlInsRangeStart customXmlInsRangeEnd customXmlDelRangeStart
customXmlDelRangeEnd customXmlMoveFromRangeStart customXmlMoveFromRangeEnd
customXmlMoveToRangeStart customXmlMoveToRangeEnd cellIns cellDel cellMerge
trackRevisions delText delInstrText conflictIns conflictDel numberingChange
""".split())
INSERTION_XML = re.compile(rb"<w:ins\s[^>]*>(.*?)</w:ins>", re.DOTALL)


def digest(data):
    return hashlib.sha256(data).hexdigest()


def check_preflight(script_dir):
    repo = script_dir.parent
    result = subprocess.run(
        ["node", str(repo / "verify-authoritative-cv.mjs")],
        cwd=repo, text=True, capture_output=True, check=False,
    )
    try:
        receipt = json.loads(result.stdout)
    except Exception:
        raise RuntimeError("Authoritative CV preflight did not return valid JSON.")
    if result.returncode != 0 or receipt.get("status") != "PASS":
        raise RuntimeError("Authoritative CV preflight BLOCKED: " + json.dumps(receipt))
    return receipt


def xml_text(root):
    return "".join((node.text or "") for node in root.findall(".//w:t", NS))


def structure_signature(root):
    clone = copy.deepcopy(root)
    for node in clone.findall(".//w:t", NS):
        node.text = "TEXT"
    return ET.tostring(clone, encoding="unicode")


def accept_insertion(document_xml, approved_text):
    root = ET.fromstring(document_xml)
    insertions = [(p, el) for p in root.iter() for el in p if el.tag == f"{{{W}}}ins"]
    if not insertions and approved_text is None:
        return document_xml
    if len(insertions) != 1 or approved_text is None:
        raise RuntimeError("Expected exactly the approved inline text insertion.")
    paragraph, insertion = insertions[0]
    if (paragraph.tag != f"{{{W}}}p" or xml_text(insertion) != approved_text
            or not len(insertion)
            or any(run.tag != f"{{{W}}}r" for run in insertion)
            or any(not node.tag.startswith(f"{{{W}}}") or node.tag.split("}")[-1]
                   not in {"r", "t", "rPr", "rFonts", "b", "bCs", "i", "iCs",
                           "color", "sz", "szCs", "lang", "u", "noProof"}
                   for node in insertion.iter() if node is not insertion)):
        raise RuntimeError("Insertion contains unexpected text or markup.")
    position = list(paragraph).index(insertion)
    paragraph[position:position + 1] = list(insertion)
    cleaned, count = INSERTION_XML.subn(lambda match: match[1], document_xml)
    if count != 1 or ET.tostring(ET.fromstring(cleaned)) != ET.tostring(root):
        raise RuntimeError("Accepting the insertion would change surrounding content or format.")
    return cleaned


def require_clean_document(parts):
    for name, data in parts.items():
        if not name.startswith("word/"):
            continue
        if name.split("/")[-1].lower().startswith("comments"):
            raise RuntimeError("DOCX has an unresolved comments part.")
        if not name.endswith((".xml", ".rels")):
            continue
        for node in ET.fromstring(data).iter():
            if not isinstance(node.tag, str):
                continue
            local = node.tag.rsplit("}", 1)[-1]
            if (local in REVISION_TAGS or local.endswith(("PrChange", "GridChange"))
                    or local.lower().startswith("comment")
                    or node.get("Type", "").rsplit("/", 1)[-1].lower().startswith("comments")):
                raise RuntimeError(f"Unresolved revision or comment markup in {name}: {local}")


def tailoring_paragraphs(root):
    section = ""
    for paragraph in root.findall("./w:body/w:p", NS):
        if paragraph.find("w:pPr/w:pBdr", NS) is not None:
            section = xml_text(paragraph).strip().casefold()
            continue
        if paragraph.find("w:pPr/w:tabs", NS) is not None:
            continue
        if section in {"summary", "professional summary"} or (
                section in {"experience", "professional experience", "work experience",
                            "additional experience"}
                and paragraph.find("w:pPr/w:numPr", NS) is not None):
            yield paragraph


def replace_text(document_xml, old, new):
    root = ET.fromstring(document_xml)
    if xml_text(root).count(old) != 1:
        raise RuntimeError("Each replacement must match exactly once in document text.")
    matches = [node for paragraph in tailoring_paragraphs(root)
               for node in paragraph.findall("./w:r/w:t", NS) if old in (node.text or "")]
    old_xml, new_xml = escape(old).encode("utf-8"), escape(new).encode("utf-8")
    if len(matches) != 1 or document_xml.count(old_xml) != 1:
        raise RuntimeError("Replacement must be in one editable summary or experience text run.")
    before = matches[0].text
    after = before.replace(old, new, 1)
    if (not after.strip() or before.startswith(" ") != after.startswith(" ")
            or before.endswith(" ") != after.endswith(" ")):
        raise RuntimeError("Replacement would change Word run boundary whitespace.")
    matches[0].text = after
    updated = document_xml.replace(old_xml, new_xml, 1)
    if ET.tostring(ET.fromstring(updated)) != ET.tostring(root):
        raise RuntimeError("Replacement would change another Word text run or formatting.")
    return updated


def count_right_tabs(root):
    return sum(
        any(tab.get(f"{{{W}}}val") == "right"
            for tab in paragraph.findall("./w:pPr/w:tabs/w:tab", NS))
        for paragraph in root.findall("./w:body/w:p", NS)
    )


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", type=Path, help="Must be the registered current master")
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument("--old")
    parser.add_argument("--new")
    parser.add_argument("--replace", nargs=2, action="append", metavar=("OLD", "NEW"),
                        help="One exact replacement; may be repeated")
    parser.add_argument("--accept-insertion", help="Exact approved insertion text, including spaces")
    args = parser.parse_args()

    script_dir = Path(__file__).resolve().parent
    receipt = check_preflight(script_dir)
    data_root = Path(receipt["data_root"])
    manifest = json.loads((data_root / "documents" / "authoritative-cv.json").read_text(encoding="utf-8"))
    registered = (data_root / manifest["source"]["registered_path"]).resolve()
    source = args.source.resolve() if args.source else registered
    output = args.output.resolve()
    if source != registered:
        parser.error("Source must be the currently registered authoritative master.")
    if not source.is_file() or source.suffix.lower() != ".docx":
        parser.error("Registered source must be an existing DOCX.")
    if output.exists() or output.suffix.lower() != ".docx" or not output.parent.is_dir():
        parser.error("Output must be a new .docx file in an existing directory.")
    if not output.is_relative_to((data_root / "output").resolve()):
        parser.error("Tailored DOCX output must be saved under DATA_ROOT/output/.")
    if (args.old is None) != (args.new is None):
        parser.error("Supply both --old and --new, or neither.")
    replacements = list(args.replace or [])
    if args.old is not None:
        replacements.append([args.old, args.new])
    if any(not old or any(c in new for c in "\r\n\t") for old, new in replacements):
        parser.error("Supply nonempty search text and keep each replacement on one line.")

    original_bytes = source.read_bytes()
    source_hash = digest(original_bytes)
    if source_hash != receipt["master_sha256"]:
        raise RuntimeError("Source no longer matches the verified master receipt.")
    with zipfile.ZipFile(io.BytesIO(original_bytes), "r") as original_zip:
        names = original_zip.namelist()
        if len(names) != len(set(names)) or "word/document.xml" not in names:
            raise RuntimeError("DOCX package has duplicate names or no document.xml.")
        entries = [(info, original_zip.read(info.filename)) for info in original_zip.infolist()]
        parts = {info.filename: data for info, data in entries}
    original_xml = parts["word/document.xml"]
    original_root = ET.fromstring(original_xml)
    clean_xml = accept_insertion(original_xml, args.accept_insertion)
    clean_root = ET.fromstring(clean_xml)
    if xml_text(clean_root) != xml_text(original_root):
        raise RuntimeError("Accepting the insertion changed visible document text.")
    document_xml = clean_xml
    for old, new in replacements:
        document_xml = replace_text(document_xml, old, new)
    parts["word/document.xml"] = document_xml
    require_clean_document(parts)
    expected_root = ET.fromstring(document_xml)
    if structure_signature(expected_root) != structure_signature(clean_root):
        raise RuntimeError("Tailoring changed Word formatting or structure.")
    with tempfile.NamedTemporaryFile(dir=output.parent, suffix=".docx", delete=False) as temp:
        temp_path = Path(temp.name)
    try:
        if document_xml == original_xml:
            temp_path.write_bytes(original_bytes)
        else:
            with zipfile.ZipFile(temp_path, "w") as destination:
                for info, _data in entries:
                    destination.writestr(info, parts[info.filename])
        with zipfile.ZipFile(temp_path, "r") as generated:
            if generated.namelist() != names or any(
                    generated.read(name) != data for name, data in parts.items()):
                raise RuntimeError("Generated DOCX package differs from the validated package.")
        if check_preflight(script_dir) != receipt or digest(source.read_bytes()) != source_hash:
            raise RuntimeError("Authoritative registration changed during processing.")
        # Publish the checked file in one step without replacing an existing output.
        os.link(temp_path, output)
    finally:
        temp_path.unlink(missing_ok=True)

    if digest(source.read_bytes()) != source_hash:
        output.unlink(missing_ok=True)
        raise RuntimeError("Authoritative source changed during processing.")
    print(json.dumps({
        "status": "PASS", "source_sha256": source_hash,
        "source_unchanged": True, "output": str(output),
        "output_sha256": digest(output.read_bytes()),
        "replacement_count": len(replacements),
        "right_aligned_tab_paragraphs": count_right_tabs(expected_root),
        "non_document_parts_unchanged": len(parts) - 1,
        "approved_insertion_accepted": clean_xml != original_xml,
        "revision_and_comment_check": "PASS",
        "word_structure_and_formatting_properties": "PASS",
        "page_rendering": "NOT_VERIFIED",
    }))


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        print(json.dumps({"status": "BLOCKED", "message": str(error)}), file=sys.stderr)
        sys.exit(1)
