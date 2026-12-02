// Transcribed from controller/T.OAnalyticsSplunkAdminExam.pdf, pages 7–8.
// Match content rather than position so existing database question IDs are preserved.
const TITLE = "T.O Analytics Splunk Admin Exam Quiz";
const corrections = [
  {
    matches: (text) => text.startsWith("This file has been manually created on a universal forwarder"),
    question: `This inputs.conf file has been manually created on a universal forwarder:

/opt/splunkforwarder/etc/apps/my_TA/local/inputs.conf
[monitor:///var/log/messages]
sourcetype=syslog
index=syslog

A new Splunk admin connects the universal forwarder to a deployment server and deploys the same app with a new inputs.conf file:

/opt/splunk/etc/deployment-apps/my_TA/local/inputs.conf
[monitor:///var/log/maillog]
sourcetype=maillog
index=syslog

Which file is now monitored?`,
    options: ["/var/log/messages", "/var/log/maillog", "/var/log/maillog and /var/log/messages", "none of the above"],
    correct: ["/var/log/maillog"],
  },
  {
    matches: (text) => text.startsWith("An add-on has configured field aliases for source IP address"),
    question: `An add-on has configured field aliases for source IP address and destination IP address fields. A specific user prefers not to have those fields present in their user context. Based on the default props.conf below, which stanza can be added to SPLUNK_HOME/etc/users/buttercup/myTA/local/props.conf to disable the field aliases?

SPLUNK_HOME/etc/apps/myTA/default/props.conf
[mySourcetype]
FIELDALIAS-cim-src_ip = sourceIPAddress as src_ip
FIELDALIAS-cim-dest-ip = destinationIPAddress as dest_ip`,
    options: [
      "[mySourcetype]\ndisable FIELDALIAS-cim-src_ip\ndisable FIELDALIAS-cim-dest-ip",
      "[mySourcetype]\nFIELDALIAS-cim-src_ip =\nFIELDALIAS-cim-dest-ip =",
      "[mySourcetype]\nunset FIELDALIAS-cim-src_ip\nunset FIELDALIAS-cim-dest-ip",
      "[mySourcetype]\n#FIELDALIAS-cim-src_ip = sourceIPAddress as src_ip\n#FIELDALIAS-cim-dest-ip = destinationIPAddress as dest_ip",
    ],
    correct: ["[mySourcetype]\nFIELDALIAS-cim-src_ip =\nFIELDALIAS-cim-dest-ip ="],
  },
];

function applySplunkAdminQuizCorrections(quiz) {
  if (!quiz || quiz.title !== TITLE) return quiz;
  const result = typeof quiz.toObject === "function" ? quiz.toObject() : { ...quiz };
  result.questions = (result.questions || []).map((question) => {
    const correction = corrections.find((entry) => entry.matches(question.question || ""));
    if (!correction) return question;
    const { matches, ...content } = correction;
    return { ...question, ...content, multi: false };
  });
  return result;
}

module.exports = { applySplunkAdminQuizCorrections };
