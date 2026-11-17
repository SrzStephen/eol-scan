variable "k8s_version" {
  default = "1.33"
}

resource "aws_eks_cluster" "main" {
  name    = "demo"
  version = var.k8s_version
}

resource "aws_rds_cluster" "db" {
  cluster_identifier = "demo"
  engine             = "aurora-postgresql"
  engine_version     = "13.9"
}
