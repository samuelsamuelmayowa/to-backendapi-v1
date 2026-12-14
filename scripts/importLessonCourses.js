'use strict';
// Splunk and Stocks lessons are still written in the website's code. This copies them into
// data/lessonCourses.json so the mobile app can load them. Run it after changing the lessons:
//   node scripts/importLessonCourses.js [path to the t-o-analytics folder]
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const OUTPUT = path.join(__dirname, '../data/lessonCourses.json');

async function readWebsiteCourses(website) {
  const components = path.join(website, 'src/components');
  const source = fs.readFileSync(path.join(components, 'splunk2026Data.js'), 'utf8');
  const splunk = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`);
  const portal = fs.readFileSync(path.join(components, 'StockPortal.jsx'), 'utf8').replace(/\r\n/g, '\n');
  const list = name => {
    const match = portal.match(new RegExp(`^const ${name} = (\\[\\n[\\s\\S]*?\\n\\]);`, 'm'));
    if (!match) throw new Error(`${name} was not found in StockPortal.jsx.`);
    return JSON.parse(vm.runInNewContext(`JSON.stringify(${match[1]})`, {}, { timeout: 1000 }));
  };
  const [stocks] = list('stockCourses');
  return {
    splunk: {
      id: 'splunk',
      title: 'Splunk Training',
      orientation: { video: splunk.ORIENTATION_VIDEO, slides: splunk.ORIENTATION_SLIDES, url: splunk.ORIENTATION_URL },
      links: { server: splunk.SERVER_URL, developerProgram: splunk.DEVELOPER_PROGRAM_URL },
      lessons: splunk.LESSONS,
      checklist: splunk.PREP_ITEMS,
      certifications: splunk.CERTIFICATIONS,
      milestones: splunk.MILESTONES,
      vmRoles: splunk.VM_ROLES,
      assignments: [],
    },
    'stock-options': {
      id: stocks.id,
      title: stocks.title,
      // The website marks a Stocks class complete once this share of its video is watched.
      completeAtWatched: 0.9,
      lessons: stocks.classes.map(({ desc, ...lesson }, index) => ({ ...lesson, number: index + 1, description: desc })),
      checklist: [],
      assignments: list('stockAssignments'),
    },
  };
}

if (require.main === module) {
  readWebsiteCourses(path.resolve(process.argv[2] || path.join(__dirname, '../../t-o-analytics'))).then(courses => {
    fs.writeFileSync(OUTPUT, `${JSON.stringify(courses, null, 2)}\n`);
    console.log(`Saved ${Object.values(courses).map(course => `${course.title}: ${course.lessons.length} lessons`).join(', ')}.`);
  }).catch(error => { console.error(error.message); process.exitCode = 1; });
}
module.exports = { readWebsiteCourses };
