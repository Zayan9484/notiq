# Hosted pilot setup

Set up a private HTTPS backend and employee sign-in before distributing an employee build. The public Moodle host is a fictional test fixture. Keep real provider credentials and extension signing keys outside Git.

Build the extension with `npm run package:employee -- --backend https://your-host.example`. Consult the hosted server configuration and hosted verification script for required settings.
