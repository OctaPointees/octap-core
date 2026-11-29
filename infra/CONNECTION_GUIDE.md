# Connecting to the staging database

How to open the staging Postgres (AWS RDS) in DBeaver or pgAdmin from your own computer.

The database has no public address. You reach it through an **SSM tunnel**: AWS Systems Manager
forwards a port on your machine (`localhost:15432`) to the database, through a small host inside
AWS (`octap-staging-db-tunnel`). Nothing is open to the internet and there is no SSH key; AWS checks
your AWS login, and Postgres checks your database login.

```
DBeaver ─► localhost:15432 ─► Session Manager plugin ─► AWS Systems Manager ─► tunnel host ─► RDS Postgres
```

It works from any network that allows outbound HTTPS, on Windows, macOS or Linux.

## What you need

| | Where it comes from |
| --- | --- |
| **AWS CLI v2** | <https://aws.amazon.com/cli/> |
| **Session Manager plugin** | <https://docs.aws.amazon.com/systems-manager/latest/userguide/session-manager-working-with-install-plugin.html> |
| **DBeaver or pgAdmin** | Any recent version |
| **An AWS login** that may start a session on the tunnel host | Ask whoever runs staging infra. Your own, never someone else's keys |
| **A database login** (user and password) | Ask whoever runs staging infra, privately |

Never paste a password, access key or connection string into a chat, a ticket, a PR or a file in a
repository. If one leaks, tell the infra owner so it can be changed.

## 1. Set up your AWS login (once)

```sh
aws configure --profile octap-db
# AWS Access Key ID:     <your key>
# AWS Secret Access Key: <your secret>
# Default region name:   ap-southeast-2
# Default output format: json
```

Check it: `aws sts get-caller-identity --profile octap-db` prints your user.

## 2. Open the tunnel

Find the tunnel host, then forward the port. Leave this window open while you use the database.

**Git Bash, macOS or Linux:**

```sh
ID=$(aws ec2 describe-instances --profile octap-db --region ap-southeast-2 \
  --filters Name=tag:Name,Values=octap-staging-db-tunnel Name=instance-state-name,Values=running \
  --query 'Reservations[0].Instances[0].InstanceId' --output text)

aws ssm start-session --profile octap-db --region ap-southeast-2 --target "$ID" \
  --document-name AWS-StartPortForwardingSessionToRemoteHost \
  --parameters host=octap-staging.c58u6c6mm40a.ap-southeast-2.rds.amazonaws.com,portNumber=5432,localPortNumber=15432
```

**PowerShell:**

```powershell
$ID = aws ec2 describe-instances --profile octap-db --region ap-southeast-2 --filters Name=tag:Name,Values=octap-staging-db-tunnel Name=instance-state-name,Values=running --query 'Reservations[0].Instances[0].InstanceId' --output text
aws ssm start-session --profile octap-db --region ap-southeast-2 --target $ID --document-name AWS-StartPortForwardingSessionToRemoteHost --parameters host=octap-staging.c58u6c6mm40a.ap-southeast-2.rds.amazonaws.com,portNumber=5432,localPortNumber=15432
```

It is ready when it prints:

```
Port 15432 opened for sessionId ...
Waiting for connections...
```

Close it with **Ctrl+C** when you're done.

## 3. Connect DBeaver

**Database → New Database Connection → PostgreSQL**, then:

| Field | Value |
| --- | --- |
| Connect by | Host |
| Host | `localhost` (not the RDS address) |
| Port | `15432` |
| Database | `octap` (not `postgres`) |
| Username / Password | your database login |
| **SSL** tab | tick **Use SSL**, SSL mode `require` |

Click **Test Connection** (DBeaver may offer to download the PostgreSQL driver the first time). Core's
tables are in the `public` schema.

**pgAdmin:** Register → Server. Connection tab: host `localhost`, port `15432`, maintenance database
`octap`, your username and password. Parameters tab: SSL mode `require`.

To check the server's certificate as well, use SSL mode `verify-ca` with
`infra/certs/rds-global-bundle.pem` as the root certificate. `verify-full` fails through the tunnel:
the certificate names the RDS address, not `localhost`.

## Troubleshooting

| You see | Cause and fix |
| --- | --- |
| `TargetNotConnected`, or `$ID` is `None` | The tunnel host is off. Ask the infra owner to turn it on (`db_tunnel_enabled`, [README](README.md#the-database-from-a-laptop-oct-357)) |
| `SessionManagerPlugin is not found` | Install the Session Manager plugin, then open a new terminal |
| `AccessDeniedException` on `StartSession` | Your AWS login may not open the tunnel. Ask the infra owner |
| `InvalidClientTokenId` / `ExpiredToken` | Your AWS keys are wrong or expired. Run `aws configure --profile octap-db` again |
| `[200~cd: command not found` in Git Bash | A paste artefact. Retype the first command |
| `Port 15432 already in use` | Another tunnel is open. Close it, or use another `localPortNumber` and the same port in DBeaver |
| DBeaver: `Connection refused` | The tunnel isn't running. Check its window says `Waiting for connections...` |
| DBeaver: `password authentication failed` | Wrong user, password or database. The database is `octap` |
| DBeaver: `no pg_hba.conf entry ... no encryption` | SSL is off. Tick Use SSL, mode `require` |

## Be careful

This is the shared staging database: the API, the workers and every teammate use it. Read freely;
don't change data by hand. A fix to data goes through a migration or an operator script, so it is
reviewed and repeatable.

## For the infra owner: giving a teammate access

The AWS login needs only this policy (an IAM user per person). It can find the tunnel host and open
a port-forward to it, and nothing else: no secrets, no changes.

```json
{
  "Version": "2012-10-17",
  "Statement": [
    { "Effect": "Allow", "Action": "ec2:DescribeInstances", "Resource": "*" },
    {
      "Effect": "Allow",
      "Action": "ssm:StartSession",
      "Resource": "arn:aws:ec2:ap-southeast-2:967307910342:instance/*",
      "Condition": { "StringEquals": { "ssm:resourceTag/Name": "octap-staging-db-tunnel" } }
    },
    {
      "Effect": "Allow",
      "Action": "ssm:StartSession",
      "Resource": "arn:aws:ssm:ap-southeast-2::document/AWS-StartPortForwardingSessionToRemoteHost"
    },
    {
      "Effect": "Allow",
      "Action": ["ssm:TerminateSession", "ssm:ResumeSession"],
      "Resource": "arn:aws:ssm:*:*:session/${aws:username}-*"
    }
  ]
}
```

Give each person their own database login rather than `octap_admin`, which Core itself runs as
(sharing it means a leak or a password change touches the app). Hand passwords over privately.
