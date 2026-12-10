const headers = {
  Authorization: `Bearer ${process.env.PAPERCLIP_API_KEY}`,
  "X-Paperclip-Run-Id": process.env.PAPERCLIP_RUN_ID,
  "Content-Type": "application/json",
};
const base = `${process.env.PAPERCLIP_API_URL}/api`;
const runResponse = await fetch(`${base}/heartbeat-runs/${process.env.PAPERCLIP_RUN_ID}`, { headers });
if (!runResponse.ok) throw new Error(`Run read failed: ${runResponse.status}`);
const run = await runResponse.json();
// Comment and park the task in one update, so the successful run does not queue
// follow-up runs that comment again while the spec asserts read state.
const response = await fetch(`${base}/issues/${run.contextSnapshot.issueId}`, {
  method: "PATCH", headers, body: JSON.stringify({ status: "backlog", comment: "An update from another actor." }),
});
if (!response.ok) throw new Error(`Update failed: ${response.status} ${await response.text()}`);
