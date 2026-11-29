resource "aws_vpc" "this" {
  cidr_block = "{{ .CidrBlock }}"

  tags = {
    Name        = "{{ .VpcName }}"
    Environment = "{{ .Environment }}"
  }
}
