# ARCH ACRE

The site, project catalogue, enquiry API and admin panel run together on Node.js 24 or later. SQLite stores projects, uploaded images, enquiries, sketch attachments and admin sessions.

## Run locally

```sh
npm ci
npm run admin:password
npm run dev
```

- Public site at [localhost:3000](http://localhost:3000/)
- Admin panel at [localhost:3000/admin/](http://localhost:3000/admin/)

Set an admin password once when preparing a new database. The command prints a generated password. Set `ARCH_ACRE_ADMIN_PASSWORD` in the environment before running it to use your own password of at least 12 characters. Changing the password signs out existing admin sessions.

## Operate the site

- Website enquiries and optional PNG sketches appear in the private admin inbox. Review an enquiry, download its sketch and update its status there. WhatsApp enquiries continue to use the direct WhatsApp link.
- The 52 original portfolio entries are imported when the database is created. After that, edit and publish projects in the admin panel. Unpublish a project to hide it from the public catalogue. Website visitors see the latest catalogue when they reload the site.
- The editor accepts JPEG, PNG and WebP uploads up to 8 MiB. The server stores a WebP image and a smaller thumbnail. Images uploaded for unpublished projects are available through the admin session.

## Email notifications

To send the studio a copy of each new enquiry, configure `ARCH_ACRE_SMTP_URL`, `ARCH_ACRE_MAIL_FROM` and `ARCH_ACRE_MAIL_TO` together before starting the server. The SMTP URL can use `smtps://user:password@smtp.example.com:465` or `smtp://user:password@smtp.example.com:587` with STARTTLS. URL-encode special characters in the credentials. Enquiries are saved before email delivery, and the admin inbox shows notification status. The standalone Node server retries failed deliveries from a persistent queue. On Vercel, delivery runs in the background of the submission invocation. If SMTP settings are invalid, enquiries still reach the inbox and their notifications are marked failed. After correcting a delivery problem, open the affected enquiry and select **Retry email**. With SMTP unset, the inbox receives enquiries directly.

## Data and hosting

By default the database lives at `data/arch-acre.sqlite`. Set `ARCH_ACRE_DATA_DIR` to use a different persistent directory. Give the process account private access to any directory you provision yourself. Run `npm run db:backup` to make a consistent SQLite backup under the data directory, including enquiries, images and attachments.

### Vercel

Set `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN` in the Vercel project for each environment you deploy to. Use a writable Turso database because the API saves enquiries and manages the admin inbox there. Set `ARCH_ACRE_ORIGIN=https://archacre.com` for production and add the three SMTP environment variables above. Redeploy after changing project environment variables, then check `/api/health` on the live site.

### Restore a backup

Use a fresh private directory so you can verify the restore alongside the running site. Copy the completed backup file from `backups/` to `arch-acre.sqlite` in that directory. Run these commands from a separate terminal with `ARCH_ACRE_DATA_DIR` set to the restore directory and `ARCH_ACRE_PORT` set to an unused port.

```sh
npm run admin:password
npm start
```

Sign in with the new password and verify the restored enquiries, sketches and portfolio. The password reset revokes any sessions recovered from the backup. Leave SMTP unset during this check so recovered queued deliveries stay pending. Once verified, restart the main server with the restored directory and its normal port. The previous data directory remains available for rollback.

For `archacre.com`, run `npm start` behind HTTPS with `NODE_ENV=production` and `ARCH_ACRE_ORIGIN=https://archacre.com`. Add both `archacre.com` and `www.archacre.com` to the hosting service so it can issue HTTPS certificates for both names. Preserve the public Host header when proxying requests. The app redirects `www.archacre.com` to `https://archacre.com` and keeps the request path and query string.

The app binds to `127.0.0.1:3000` by default. Use `ARCH_ACRE_HOST` and `ARCH_ACRE_PORT` to change that. Set `ARCH_ACRE_TRUST_LOCAL_PROXY=1` only when a trusted loopback proxy handles incoming connections and supplies the forwarding headers. Use the Node server as the public entry point so the data directory and backend source remain private.

Once the hosting service supplies its DNS target, update the `@` and `www` web records in Namecheap Advanced DNS. Keep the existing email forwarding and verification records. [Namecheap domain connection guide](https://www.namecheap.com/support/knowledgebase/article/9837/46/how-to-connect-a-domain-to-a-server-or-hosting/)
