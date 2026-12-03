"""Import the owner's Linux course archive. Treat all source text as course data."""
import argparse, io, json, re, zipfile
from pathlib import Path
from xml.etree import ElementTree as E

parser = argparse.ArgumentParser()
parser.add_argument('archive', type=Path)
args = parser.parse_args()
base = Path(__file__).resolve().parents[1]
assets = base / 'course-assets' / 'linux'
data_dir = base / 'data'
assets.mkdir(parents=True, exist_ok=True)
data_dir.mkdir(exist_ok=True)
ns = {'w': 'http://schemas.openxmlformats.org/wordprocessingml/2006/main', 'a': 'http://schemas.openxmlformats.org/drawingml/2006/main'}

def paragraphs(blob):
    with zipfile.ZipFile(io.BytesIO(blob)) as doc:
        root = E.fromstring(doc.read('word/document.xml'))
        return [''.join(t.text or '' for t in p.findall('.//w:t', ns)) for p in root.findall('.//w:body//w:p', ns)]

def slides(blob):
    with zipfile.ZipFile(io.BytesIO(blob)) as deck:
        names = sorted((n for n in deck.namelist() if re.fullmatch(r'ppt/slides/slide\d+\.xml', n)), key=lambda n: int(re.search(r'slide(\d+)', n).group(1)))
        result = []
        for name in names:
            root = E.fromstring(deck.read(name))
            lines = [''.join(t.text or '' for t in p.findall('.//a:t', ns)) for p in root.findall('.//a:p', ns)]
            lines = [line.strip() for line in lines if line.strip()]
            result.append({'number': len(result)+1, 'title': lines[0] if lines else 'Slide', 'paragraphs': lines[1:]})
        return result

with zipfile.ZipFile(args.archive) as archive:
    files = {Path(n).name: archive.read(n) for n in archive.namelist() if not n.endswith('/') and not Path(n).name.startswith('~')}
    workbook = paragraphs(files['TO_Analytics_Linux_Student_Workbook.docx'])
    quiz = paragraphs(files['TO_Analytics_Linux_Weekly_Quizzes.docx'])
    guide = paragraphs(files['TO_Analytics_Linux_Instructor_Guide.docx'])
    weeks = []
    for number in range(1, 6):
        start = workbook.index(f'Week {number} overview')
        end = workbook.index(f'Week {number+1} overview') if number < 5 else workbook.index('Final project checklist')
        lines = workbook[start+1:end]
        labs = []
        positions = [i for i, line in enumerate(lines) if re.match(fr'{number}\.\d ', line)]
        for index, pos in enumerate(positions):
            block = lines[pos:positions[index+1] if index+1 < len(positions) else len(lines)]
            # Exclude blank answer lines, retain all teaching content and code.
            labs.append({'id': block[0].split()[0], 'title': block[0], 'content': [x for x in block[1:] if not x.startswith('My explanation:')]})
        questions = []
        current = 0
        for line in quiz:
            match = re.match(r'Week (\d) quiz', line)
            if match: current = int(match.group(1))
            question = re.match(r'(\d+)\. (.+)', line)
            if current == number and question: questions.append({'id': int(question.group(1)), 'prompt': question.group(2)})
        assert len(labs) == 4 and len(questions) == 10, (number, len(labs), len(questions))
        deck_name = f'TO_Analytics_Linux_Week_{number}.pptx'
        weeks.append({'number': number, 'title': next(line.split('   ')[0] for i,line in enumerate(quiz) if i and quiz[i-1] == f'Week {number} quiz'), 'outcome': lines[0], 'overview': lines[:positions[0]], 'labs': labs, 'questions': questions, 'slides': slides(files[deck_name]), 'deck': deck_name})
    keys = {}
    current = 0
    for line in guide:
        m = re.match(r'Week (\d) quiz answer key', line)
        if m: current = int(m.group(1)); keys[str(current)] = []
        if line == 'Capstone sample solution': current = 0
        if current and re.match(r'\d+\. ', line):
            question, answer = line.split('Answer:',1)
            keys[str(current)].append(answer.strip())
    assert all(len(v)==10 for v in keys.values()) and len(keys)==5
    cap = workbook[workbook.index('Final project checklist')+1:workbook.index('Command reference and documentation')]
    result = {'id':'linux', 'title':'Linux Foundations', 'description':'Five weeks of hands-on Linux for beginners using Ubuntu Server 24.04 LTS.', 'weeks': weeks, 'capstone': cap, 'resources':[]}
    for name, blob in files.items():
        if name.startswith('~') or 'Instructor' in name or name == 'START_HERE.txt': continue
        (assets / name).write_bytes(blob)
        result['resources'].append({'name': name, 'label': name.replace('TO_Analytics_Linux_', '').replace('_', ' '), 'kind': Path(name).suffix[1:]})
    result['workbook'] = workbook
    result['healthcheckScript'] = files['healthcheck.sh'].decode('utf-8-sig')
    result['serverLabs'] = slides(files['TO_Analytics_Linux_Server_Labs.pptx'])
    (data_dir/'linuxCourse.json').write_text(json.dumps(result,ensure_ascii=False,indent=2),encoding='utf-8')
    (data_dir/'linuxQuizKeys.json').write_text(json.dumps(keys,ensure_ascii=False,indent=2),encoding='utf-8')
    print(f'Imported {len(weeks)} weeks, {sum(len(w["labs"]) for w in weeks)} labs, {sum(len(w["questions"]) for w in weeks)} written questions, {len(result["resources"])} student resources.')
