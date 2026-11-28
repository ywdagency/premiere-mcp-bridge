# Premiere MCP Bridge 0.4.16 preview verification

The companion waits up to 30 seconds for a confirmed Codex session lock to clear. It then reads the current Premiere context and dispatches the prompt. Stop cancels the wait. If the lock persists, Retry keeps the original message and replaces its empty failed reply in the same chat. Failures after a turn might have been dispatched are outside automatic retry.

The local macOS installation restored the selected conversation and its existing answer after restarting Premiere. Native checks confirmed waiting, retrying in place and stopping on a held Codex session. After the companion update, one live check reached the waiting state in 2.1 seconds and completed Stop in another 2.1 seconds, without collecting a snapshot while the session was occupied.

The companion reuses the exact project and sequence check made at send acceptance for up to 500 ms. It verifies the same context again before using the snapshot. In three interleaved pairs of read-only runs in the same live project, median snapshot time fell from 4.25 to 2.86 seconds. Median acceptance check plus snapshot time fell from 5.63 to 4.22 seconds. These reads excluded Codex and panel polling.

The private local history records elapsed time to collect context and, when Codex returns text, time from request acceptance and from model dispatch to the first visible text. All 271 automated tests passed. The Codex app-server fixture verified releasing the lock, collecting current context, submitting one turn and streaming its reply. The updated companion was activated within the same Premiere session and retained the exact selected chat history.

A read-only probe confirmed that the same Codex thread rejected resume while another client held it. The owning app-server used stdio, and the installed CLI did not provide a proxy connection to that writer. The probe ended before turn dispatch and left the conversation intact.

After the original session became available, two new native requests in the same existing conversation produced streaming answers and preserved the original history. The panel view published first text at 7.26 and 8.12 seconds from writing the request. Premiere context collection took 2.55 and 2.30 seconds. Codex took 2.17 and 3.70 seconds from model dispatch to first text. On a third request, Stop was acknowledged while the reply was streaming and returned an interrupted turn with its partial text intact 1.31 seconds later. All three requests used the prior Codex thread and appeared once in durable history.

After a normal Premiere relaunch and companion restart, reopening the same project automatically restored the same selected conversation. The new native session published both new complete answers and the interrupted answer with its partial text. The durable history matched exactly before and after the restart.
