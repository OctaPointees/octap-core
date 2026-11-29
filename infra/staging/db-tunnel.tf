# A tunnel host to reach the private Postgres from a laptop (OCT-357), through an SSM port-forward:
# no inbound port, no SSH key, only AWS credentials allowed to start a session on it. Off by
# default (db_tunnel_enabled). A t4g.micro: the account is on the AWS free plan, which refuses
# t4g.nano (InvalidParameterCombination). About $10 a month while on once off the free plan.
#
# It gets a public address for outbound calls to SSM only: there is no NAT gateway, and SSM's VPC
# endpoints (three, per zone) would cost more than the host.

locals {
  db_tunnel = var.db_tunnel_enabled ? 1 : 0
}

# Amazon Linux 2023 ships the SSM agent.
data "aws_ssm_parameter" "al2023_arm64" {
  count = local.db_tunnel
  name  = "/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-arm64"
}

resource "aws_security_group" "db_tunnel" {
  count       = local.db_tunnel
  name        = "${var.name}-db-tunnel"
  description = "SSM tunnel host to Postgres: no inbound"
  vpc_id      = aws_vpc.main.id
  tags        = { Name = "${var.name}-db-tunnel" }
}

# The SSM agent talks to SSM over HTTPS; nothing else leaves the host but Postgres.
resource "aws_vpc_security_group_egress_rule" "db_tunnel_https" {
  count             = local.db_tunnel
  security_group_id = aws_security_group.db_tunnel[0].id
  ip_protocol       = "tcp"
  from_port         = 443
  to_port           = 443
  cidr_ipv4         = "0.0.0.0/0"
}

resource "aws_vpc_security_group_egress_rule" "db_tunnel_postgres" {
  count                        = local.db_tunnel
  security_group_id            = aws_security_group.db_tunnel[0].id
  referenced_security_group_id = aws_security_group.postgres.id
  ip_protocol                  = "tcp"
  from_port                    = 5432
  to_port                      = 5432
}

resource "aws_vpc_security_group_ingress_rule" "postgres_from_db_tunnel" {
  count                        = local.db_tunnel
  security_group_id            = aws_security_group.postgres.id
  referenced_security_group_id = aws_security_group.db_tunnel[0].id
  ip_protocol                  = "tcp"
  from_port                    = 5432
  to_port                      = 5432
}

data "aws_iam_policy_document" "ec2_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["ec2.amazonaws.com"]
    }
  }
}

# Only what the SSM agent needs: no secrets, no database credentials.
resource "aws_iam_role" "db_tunnel" {
  count              = local.db_tunnel
  name               = "${var.name}-db-tunnel"
  assume_role_policy = data.aws_iam_policy_document.ec2_assume.json
}

resource "aws_iam_role_policy_attachment" "db_tunnel_ssm" {
  count      = local.db_tunnel
  role       = aws_iam_role.db_tunnel[0].name
  policy_arn = "arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore"
}

resource "aws_iam_instance_profile" "db_tunnel" {
  count = local.db_tunnel
  name  = "${var.name}-db-tunnel"
  role  = aws_iam_role.db_tunnel[0].name
}

resource "aws_instance" "db_tunnel" {
  count                       = local.db_tunnel
  ami                         = data.aws_ssm_parameter.al2023_arm64[0].insecure_value
  instance_type               = "t4g.micro"
  subnet_id                   = aws_subnet.public[0].id
  vpc_security_group_ids      = [aws_security_group.db_tunnel[0].id]
  iam_instance_profile        = aws_iam_instance_profile.db_tunnel[0].name
  associate_public_ip_address = true

  metadata_options {
    http_tokens   = "required"
    http_endpoint = "enabled"
  }

  root_block_device {
    volume_type = "gp3"
    volume_size = 8
    encrypted   = true
  }

  tags = { Name = "${var.name}-db-tunnel" }

  # A newer AMI shouldn't replace the host on every plan; turn it off and on to update it.
  lifecycle {
    ignore_changes = [ami]
  }
}
