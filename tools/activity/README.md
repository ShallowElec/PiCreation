# PiCreation usage counts

Run one instance of `service.mjs` with Node 26 in a private, persistent working directory. It owns `counts.sqlite` and the [Shitfind project](https://shitfind.com/activity?project=5) totals for the launch, generate and export flows and revision 1 of 首次出图. Multiple independent databases would overwrite each other's totals.

- On the service host, set `PICREATION_RELEASES` to the comma-separated list of supported stable versions, such as `1.2.3,1.2.4`. Set `SHITFIND_API_TOKEN_FILE` to a private file mounted by the server's secret manager with the project API token. Keep both the token and its file off desktops.
- Run `node /path/to/tools/activity/service.mjs`. Expose only `POST /v1/count` through HTTPS to `127.0.0.1:8789`. Disable access logs, request tracing and automatic retries. Limit request rates and body size (128 bytes). Reject credentials and strip forwarding headers. Forward only the JSON body, its content type and length, and ordinary HTTP transport headers.
- Set `PICREATION_ACTIVITY_ORIGIN` for packaged desktops to the bare HTTPS origin without a trailing slash. An absent or invalid origin disables both the invitation and counting.

The endpoint accepts compact JSON such as `{"step":1}` or `{"usage":"generate_ok","version":"1.2.3","step":2}`. A 204 means the counters were incremented. Anonymous inputs can be forged and lost requests can undercount. The client never retries. The service keeps 30 UTC days of aggregate counters and publishes changed absolute totals every minute. An unchanged retry reuses the same snapshot ID. Launches are reported as feature counts because daily unique users are unavailable. See the [activity protocol](https://shitfind.com/skills/shitfind/activity.md).
