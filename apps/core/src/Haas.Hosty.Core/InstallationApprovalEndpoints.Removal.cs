using System.Net;
using System.Security.Cryptography;
using System.Text;

namespace Haas.Hosty.Core;

internal static partial class InstallationApprovalEndpoints
{
    private static IResult RemovalPage(HttpResponse response, InstallationApproval entry, string nonce)
    {
        if (entry.Status == "executing")
        {
            // Refresh the authenticated GET, never the decision POST. Closing this page does not
            // cancel work and no further decision controls are exposed while it runs.
            response.Headers["Refresh"] = $"2; url=/install/confirm/{entry.Id}";
            const string progress = """
                <section class="outcome" role="status" data-state="executing">
                  <h2 class="removal-progress"><span class="spinner" aria-hidden="true"></span>Removing app…</h2>
                  <p>This may take a while. This page will update automatically.</p>
                </section>
                """;
            var plan = entry.RemovalPlan!;
            return Results.Content(CoreBrowserPages.Approval("App removal", plan.DisplayName, plan.Version,
                entry.CallerName, progress, RemovalStyles), "text/html");
        }

        var close = entry.Status is "succeeded" or "denied";
        if (close) ProtectPage(response, closeWindow: true);
        else if (entry.Status == "pending")
            response.Headers["Content-Security-Policy"] += $"; script-src 'sha256-{RemovalScriptHash}'";
        return Results.Content(Render(entry, nonce, closeWindow: close), "text/html");
    }

    private static string RenderRemovalForm(InstallationApproval entry, AppRemovalPlan plan, string nonce)
    {
        var reviewed = entry.RemovalReviewed;
        var options = plan.Options;
        var runtime = options.DeleteRuntimeState ? "Runtime state is deleted." : "Runtime state is kept for this request.";
        var action = reviewed
            ? """<button class=danger name=decision value=approve data-busy="Removing app…">Confirm removal</button>"""
            : """<button class=primary name=decision value=removal-options data-busy="Reviewing choices…">Continue</button>""";
        var body = $$"""
            <form method=post id=removal autocomplete=off>
              <input type=hidden name=nonce value="{{WebUtility.HtmlEncode(nonce)}}">
              <input type=hidden name=removalOptions value=true>
              <input type=hidden name=removalDigest value="{{plan.DecisionDigest}}">
              <p class=muted>App ID: <code>{{WebUtility.HtmlEncode(plan.AppId)}}</code></p>
              <p>Hosty will stop and remove the app’s services. {{runtime}}</p>
              {{(reviewed ? RenderRemovalSummary(entry.Id, plan) : RenderRemovalChoices(plan))}}
              {{RenderRemovalImpact(plan, entry.CallerAppId, reviewed)}}
              <div class=actions>
                <button name=decision value=deny data-busy="Cancelling…">Cancel</button>
                {{action}}
              </div>
            </form>
            <span class=removal-status role=status></span>
            <script>{{RemovalScript}}</script>
            """;
        return CoreBrowserPages.Approval(reviewed ? "Confirm app removal · Step 2 of 2" : "Remove app · Step 1 of 2",
            plan.DisplayName, plan.Version, entry.CallerName, body, RemovalStyles);
    }

    private static string RenderRemovalChoices(AppRemovalPlan plan)
    {
        var options = plan.Options;
        var source = plan.SourceReview?.HasManagedSource == true ? ", including the local source checkout" : "";
        var choice = options.DeleteRuntimeState
            ? $"""
                <p><label><input type=checkbox name=deleteAll value=true{(options.DeleteAppDirectory ? " checked" : "")}><span>Delete all app data</span></label></p>
                <p class=muted>Leave unchecked to keep your data for reinstallation. Checking this permanently deletes the entire app folder{source}, and all Hosty backups for this app. Settings, stored secrets, cache and logs are included.</p>
                """
            : "<p class=muted>This request keeps runtime state. Full removal is unavailable.</p>";
        return "<fieldset><legend>Removal options</legend>"
            + choice
            + $"<details{(options.IgnoreRuntimeErrors ? " open" : "")}><summary>Advanced options</summary>"
            + $"<p><label><input type=checkbox name=ignoreRuntimeErrors value=true{(options.IgnoreRuntimeErrors ? " checked" : "")}><span>Ignore runtime errors</span></label></p>"
            + "<p class=muted>Continue even if services fail to stop. Some processes or containers may keep running. This requires keeping app data.</p>"
            + "</details></fieldset>"
            + (options.DeleteRuntimeState
                ? $"<p class=warning role=alert id=conflict{(options.DeleteAppDirectory && options.IgnoreRuntimeErrors ? "" : " hidden")}>Full removal requires a successful runtime shutdown. Clear Ignore runtime errors or keep app data.</p>"
                : "");
    }

    private static string RenderRemovalSummary(string id, AppRemovalPlan plan)
    {
        var options = plan.Options;
        var delete = options.DeleteAppDirectory;
        string Item(string label) => $"<div><dt>{label}</dt><dd>{(delete ? "<strong>Delete</strong>" : "Keep")}</dd></div>";
        return $"<div class=removal-heading><h2>Review choices</h2><a href=\"/install/confirm/{id}\">Edit choices</a></div>"
            + (delete ? "<input type=hidden name=deleteAll value=true>" : "")
            + "<dl class=removal-summary>"
            + Item($"App folder <code>apps/{WebUtility.HtmlEncode(plan.AppId)}</code>" + (delete ? " and all its contents" : " for reinstallation"))
            + Item("Data, settings, stored secrets, cache and logs")
            + Item("Hosty backups for this app")
            + (plan.SourceReview?.HasManagedSource == true ? Item("Local source checkout") : "")
            + "</dl>"
            + (options.IgnoreRuntimeErrors
                ? "<input type=hidden name=ignoreRuntimeErrors value=true><p class=warning>Ignore runtime errors is on. Processes or containers may keep running after removal.</p>"
                : "");
    }

    // Keep the native POST and its successful controls intact. The browser builds the form
    // data after submit, so disabling the submitter too early would drop its decision.
    private static readonly string RemovalScript = """
        const form = document.getElementById('removal');
        const conflict = document.getElementById('conflict');
        if (conflict) {
          const check = () => {
            const full = form.elements.deleteAll;
            const invalid = full.checked && form.elements.ignoreRuntimeErrors.checked;
            const previous = document.getElementById('source-check');
            if (previous) previous.hidden = full.checked !== full.defaultChecked;
            const warning = document.getElementById('source-warning');
            if (warning) warning.hidden = !full.checked;
            conflict.hidden = !invalid;
            form.querySelector('.primary').disabled = invalid;
          };
          form.addEventListener('change', check);
          check();
        }
        form.addEventListener('submit', event => {
          const button = event.submitter;
          if (!button || button.disabled || form.hasAttribute('aria-busy')) {
            event.preventDefault();
            return;
          }
          form.setAttribute('aria-busy', 'true');
          form.inert = true;
          button.classList.add('removal-progress');
          button.textContent = button.dataset.busy;
          document.querySelector('.removal-status').textContent = button.dataset.busy;
          form.addEventListener('formdata', () => {
            for (const control of form.elements) control.disabled = true;
          }, { once: true });
        });
        window.addEventListener('pageshow', event => {
          if (event.persisted) location.replace(location.pathname);
        });
        """.ReplaceLineEndings("\n");
    private static readonly string RemovalScriptHash = Convert.ToBase64String(SHA256.HashData(Encoding.UTF8.GetBytes(RemovalScript)));

    private const string RemovalStyles = """
        #removal label { display: flex; align-items: flex-start; }
        #removal details:last-child { margin-bottom: 0; }
        #removal fieldset { padding-top: 6px; }
        .removal-heading, .removal-summary > div {
          display: flex; justify-content: space-between; align-items: baseline; gap: 16px;
          border-top: 1px solid var(--soft-line); padding: 10px 0;
        }
        .removal-heading { margin-top: 22px; padding-top: 16px; }
        .removal-heading h2 { margin: 0; padding: 0; border: 0; }
        .removal-summary { display: block; margin: 0; }
        .removal-summary dt { color: var(--text); }
        .removal-summary dd, .removal-heading a { flex: none; }
        @media (max-width: 520px) {
          #removal .actions button { flex: 1 1 auto; padding-inline: 10px; }
        }
        .removal-summary strong { color: var(--danger); font-weight: 500; }
        .removal-progress { display: flex; align-items: center; justify-content: center; gap: 9px; }
        .outcome .removal-progress { justify-content: flex-start; }
        button.removal-progress:disabled { opacity: 1; cursor: wait; }
        .spinner, button.removal-progress::before {
          content: ""; flex: none; width: 1em; height: 1em; border-radius: 50%;
          border: 2px solid currentColor; border-right-color: transparent; animation: removal-spin .8s linear infinite;
        }
        @keyframes removal-spin { to { transform: rotate(360deg); } }
        @media (prefers-reduced-motion: reduce) { .spinner, button.removal-progress::before { animation: none; } }
        .removal-status { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
        """;
}
